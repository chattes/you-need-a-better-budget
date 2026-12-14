// Commit a reviewed batch (plan 5.5, 8.7). One DB transaction. Writes go through the same upsert path
// as sync (db/entities.ts upsertRow), so the browser gets the rows on its next pull by rev.
import { payeeNameFor } from '../../shared/payee.ts';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { upsertRow, type EntityName } from '../db/entities.ts';
import type { Proposal } from './categorize.ts';
import { ROW_TYPES } from './categorize.ts';
import { reconcileType } from './type-rules.ts';

/** Shown for any commit while a categorise run is still writing to the batch. */
export const SORTING_STILL_RUNNING = 'Sorting is still running.';

export const ACCOUNT_TYPES = ['cash', 'chequing', 'savings', 'credit_card', 'asset', 'liability'] as const;
const DEVICE = 'server';
const MAX_NEW_ACCOUNTS = 50;
const MAX_NEW_CATEGORIES = 200;

export const CommitBody = z.object({
  create_missing: z
    .object({
      accounts: z
        .array(
          z.object({
            id: z.uuid().optional(),
            name: z.string().trim().min(1).max(80),
            type: z.enum(ACCOUNT_TYPES),
          }),
        )
        .max(MAX_NEW_ACCOUNTS)
        .optional(),
      categories: z
        .array(
          z.object({
            id: z.uuid().optional(),
            name: z.string().trim().min(1).max(80),
            group: z.string().trim().max(80).optional(),
            type: z.enum(['expense', 'income']).optional(),
          }),
        )
        .max(MAX_NEW_CATEGORIES)
        .optional(),
    })
    .optional(),
});

export type CommitBodyInput = z.infer<typeof CommitBody>;

/** A commit refused for a reason the user can fix. `status` is the HTTP code. */
export class CommitError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'CommitError';
    this.status = status;
    this.code = code;
  }
}

export interface CommitResult {
  committed: number;
  created: { accounts: number; categories: number; groups: number; rules: number };
  /** Learned rules left alone because the user made a rule with the same pattern. */
  rules_skipped: number;
  /** Rows whose type did not match their sign (or a card payment) and were corrected. */
  normalised_types: number;
  transactions: string[];
}

interface Live {
  id: string;
  data: Record<string, unknown>;
  updated_at: string;
}

function liveRows(db: DatabaseSync, entity: EntityName): Map<string, Live> {
  const map = new Map<string, Live>();
  for (const row of db.prepare(`SELECT id, data, updated_at FROM ${entity} WHERE deleted_at IS NULL`).all()) {
    map.set(String(row.id), {
      id: String(row.id),
      data: JSON.parse(String(row.data)) as Record<string, unknown>,
      updated_at: String(row.updated_at),
    });
  }
  return map;
}

function byName(rows: Map<string, Live>): Map<string, string> {
  const map = new Map<string, string>();
  for (const r of rows.values()) {
    const name = typeof r.data.name === 'string' ? r.data.name.trim().toLowerCase() : '';
    if (name && !map.has(name)) map.set(name, r.id);
  }
  return map;
}

/** Stored updated_at moved on by at least 1 ms, so the upsert guard (strictly newer) always accepts it. */
function bumped(now: Date, stored: string | undefined): string {
  const floor = stored ? Date.parse(stored) + 1 : 0;
  return new Date(Math.max(now.getTime(), floor)).toISOString();
}

function writeRow(db: DatabaseSync, entity: EntityName, id: string, data: Record<string, unknown>, updatedAt: string): void {
  const full = { ...data, id, updated_at: updatedAt, deleted_at: null };
  upsertRow(db, entity, { id, data: JSON.stringify(full), updated_at: updatedAt, deleted_at: null });
}

/** Commits in one DB transaction. Any refusal or error rolls everything back. */
export function commitBatch(db: DatabaseSync, batchId: string, body: CommitBodyInput, now: Date): CommitResult {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = commitInTransaction(db, batchId, body, now);
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function commitInTransaction(db: DatabaseSync, batchId: string, body: CommitBodyInput, now: Date): CommitResult {
  const batch = db.prepare('SELECT status FROM import_batches WHERE id = ?').get(batchId);
  if (!batch) throw new CommitError(404, 'not_found', 'No such import batch.');
  if (batch.status === 'committed' || batch.status === 'cancelled') {
    throw new CommitError(409, 'conflict', 'This batch is already committed or cancelled.');
  }
  if (batch.status === 'categorizing') throw new CommitError(409, 'conflict', SORTING_STILL_RUNNING);

  const pending = db
    .prepare("SELECT COUNT(*) AS n FROM import_rows WHERE batch_id = ? AND is_duplicate = 0 AND status = 'pending'")
    .get(batchId);
  const pendingCount = Number(pending?.n ?? 0);
  if (pendingCount > 0) {
    throw new CommitError(409, 'conflict', `${pendingCount} row(s) are still pending. Approve or skip them first.`);
  }

  const stamp = now.toISOString();
  const create = body.create_missing ?? {};
  const accountsNow = liveRows(db, 'accounts');
  const categoriesNow = liveRows(db, 'categories');
  const groupsNow = liveRows(db, 'groups');
  const rulesNow = liveRows(db, 'rules');

  const created = { accounts: 0, categories: 0, groups: 0, rules: 0 };
  let rulesSkipped = 0;
  let normalisedTypes = 0;
  const tagIds = new Set(liveRows(db, 'tags').keys());
  const accountNameIndex = byName(accountsNow);
  const newAccounts = new Map<string, Record<string, unknown>>(); // id -> record, written at the end
  const accountById = new Map<string, Record<string, unknown>>();
  for (const [id, a] of accountsNow) accountById.set(id, a.data);

  for (const a of create.accounts ?? []) {
    const key = a.name.toLowerCase();
    // Same name already exists (live): reuse it, create nothing.
    if (accountNameIndex.has(key)) continue;
    const id = a.id ?? randomUUID();
    if (accountById.has(id)) throw new CommitError(409, 'conflict', 'A new account id is already in use.');
    const record = {
      id,
      name: a.name,
      type: a.type,
      balance: 0,
      currency: 'CAD',
      is_budget_account: ['chequing', 'savings', 'cash', 'credit_card'].includes(a.type),
      is_closed: false,
      sort_order: accountById.size,
      created_at: stamp,
      updated_at: stamp,
      device_id: DEVICE,
      deleted_at: null,
    };
    newAccounts.set(id, record);
    accountById.set(id, record);
    accountNameIndex.set(key, id);
    created.accounts++;
  }

  const groupIndex = byName(groupsNow);
  const categoryIndex = byName(categoriesNow);
  const newGroups = new Map<string, Record<string, unknown>>();
  const newCategories = new Map<string, Record<string, unknown>>();
  const categoryIds = new Set(categoriesNow.keys());
  let groupOrder = groupsNow.size;
  let categoryOrder = categoriesNow.size;

  for (const c of create.categories ?? []) {
    const name = c.name;
    const existing = categoryIndex.get(name.toLowerCase());
    if (existing) continue;
    let groupId: string | null = null;
    if (c.group) {
      const gKey = c.group.toLowerCase();
      groupId = groupIndex.get(gKey) ?? null;
      if (!groupId) {
        groupId = randomUUID();
        newGroups.set(groupId, {
          id: groupId,
          name: c.group,
          icon: 'Folder',
          color: '#64748b',
          sort_order: groupOrder++,
          is_collapsed: false,
          budget: null,
          created_at: stamp,
          updated_at: stamp,
          device_id: DEVICE,
          deleted_at: null,
        });
        groupIndex.set(gKey, groupId);
      }
    }
    const id = c.id ?? randomUUID();
    if (categoryIds.has(id) || newCategories.has(id)) throw new CommitError(409, 'conflict', 'A new category id is already in use.');
    newCategories.set(id, {
      id,
      group_id: groupId,
      name,
      icon: 'Tag',
      color: '#64748b',
      monthly_target: null,
      target_percent: null,
      cadence: 'monthly',
      due_day: null,
      rollover_mode: 'rolls_over',
      duration: 'ongoing',
      duration_month: null,
      note: '',
      goal_id: null,
      is_archived: false,
      sort_order: categoryOrder++,
      created_at: stamp,
      updated_at: stamp,
      device_id: DEVICE,
      deleted_at: null,
    });
    categoryIndex.set(name.toLowerCase(), id);
    categoryIds.add(id);
  }

  // Approved rows. Accounts for rows come from the row's account, or from the account name in the file.
  const approved = db
    .prepare(
      `SELECT id, date, amount_cents, description_raw, payee_clean, fitid, account_id, dedupe_key, proposal_json
       FROM import_rows WHERE batch_id = ? AND is_duplicate = 0 AND status = 'approved' ORDER BY row_no`,
    )
    .all(batchId);

  const txIds = new Map<string, string>();
  for (const r of approved) txIds.set(String(r.id), randomUUID());

  const balanceDelta = new Map<string, number>();
  const learned = new Map<string, Map<string, number>>();
  const txs: Array<{ id: string; data: Record<string, unknown> }> = [];

  for (const r of approved) {
    const p = JSON.parse(String(r.proposal_json)) as Partial<Proposal> & { account_name?: string | null; remember?: boolean };
    let accountId: string | null = r.account_id === null ? null : String(r.account_id);
    if (!accountId && p.account_name) accountId = accountNameIndex.get(p.account_name.toLowerCase()) ?? null;
    if (!accountId || !accountById.has(accountId)) {
      throw new CommitError(409, 'conflict', 'Some approved rows have no account. Pick a default account or create the account.');
    }

    const amount = Number(r.amount_cents);
    const proposedType = (ROW_TYPES as readonly string[]).includes(p.type ?? '') ? (p.type as string) : amount < 0 ? 'expense' : 'income';
    // The type must match the sign again here, so a stale or edited proposal cannot write an inconsistent row.
    const checked = reconcileType(amount, proposedType, p.flags ?? [], p.transfer_row_id !== undefined);
    if (checked.type !== proposedType) normalisedTypes++;
    const type = checked.type;
    const isTransfer = type === 'transfer';
    // Category must be live or created in this commit. Anything else becomes uncategorised.
    const categoryId = !isTransfer && p.category_id && categoryIds.has(p.category_id) ? p.category_id : null;

    // The key was computed once, at parse time (dedupe.ts). It is never rebuilt from the edited payee.
    const importId = String(r.dedupe_key);
    const rowTags = (p.tags ?? []).filter((tag) => tagIds.has(tag));

    const partner = p.transfer_row_id ? txIds.get(p.transfer_row_id) ?? null : null;
    const id = txIds.get(String(r.id))!;
    txs.push({
      id,
      data: {
        date: String(r.date),
        amount,
        payee_id: '',
        category_id: categoryId,
        account_id: accountId,
        goal_id: null,
        type,
        // The readable payee name (title case). Matching keys are computed from the lowercase text elsewhere.
        description: payeeNameFor(String(r.description_raw), String(r.payee_clean)),
        notes: '',
        tags: rowTags,
        is_split: false,
        split_parent_id: null,
        transfer_pair_id: isTransfer ? partner : null,
        excluded_from_budget: false,
        repeat_rule_id: null,
        import_id: importId,
        created_at: stamp,
        device_id: DEVICE,
      },
    });
    balanceDelta.set(accountId, (balanceDelta.get(accountId) ?? 0) + amount);

    if (!isTransfer && categoryId) {
      const key = String(r.payee_clean).trim().toLowerCase();
      if (key.length >= 3) {
        // "Remember this" on a row counts as two votes, so one row is enough to learn.
        const votes = learned.get(key) ?? new Map<string, number>();
        votes.set(categoryId, (votes.get(categoryId) ?? 0) + (p.remember === true ? 2 : 1));
        learned.set(key, votes);
      }
    }
  }

  // Write categories and groups first, so transactions can point at them.
  for (const [id, g] of newGroups) {
    writeRow(db, 'groups', id, g, stamp);
    created.groups++;
  }
  for (const [id, c] of newCategories) {
    writeRow(db, 'categories', id, c, stamp);
    created.categories++;
  }
  for (const [id, a] of newAccounts) {
    writeRow(db, 'accounts', id, { ...a, balance: balanceDelta.get(id) ?? 0 }, stamp);
  }

  for (const tx of txs) {
    writeRow(db, 'transactions', tx.id, tx.data, stamp);
  }

  // Existing accounts: balance moves like the browser's add() does.
  for (const [accountId, delta] of balanceDelta) {
    if (newAccounts.has(accountId) || delta === 0) continue;
    const live = accountsNow.get(accountId);
    if (!live) continue;
    const balance = Number(live.data.balance ?? 0) + delta;
    writeRow(db, 'accounts', accountId, { ...live.data, balance }, bumped(now, live.updated_at));
  }

  // Learn rules: a payee that got the same category in 2+ approved rows (plan 8.7).
  for (const [pattern, votes] of learned) {
    const sorted = [...votes.entries()].sort((a, b) => b[1] - a[1]);
    const [categoryId, count] = sorted[0]!;
    if (count < 2) continue;
    const existing = [...rulesNow.values()].find(
      (r) => typeof r.data.merchant_pattern === 'string' && r.data.merchant_pattern.toLowerCase() === pattern,
    );
    if (existing) {
      // A rule the user made (or any rule not learned) is never overwritten by a learned one.
      if (existing.data.source !== 'learned') {
        rulesSkipped++;
        continue;
      }
      if (existing.data.category_id !== categoryId) {
        writeRow(db, 'rules', existing.id, { ...existing.data, category_id: categoryId }, bumped(now, existing.updated_at));
      }
      continue;
    }
    const id = randomUUID();
    writeRow(db, 'rules', id, {
      merchant_pattern: pattern,
      category_id: categoryId,
      source: 'learned',
      match_count: 0,
      last_matched_at: null,
      created_at: stamp,
      device_id: DEVICE,
    }, stamp);
    created.rules++;
  }

  db.prepare("UPDATE import_batches SET status = 'committed', updated_at = ? WHERE id = ?").run(stamp, batchId);
  db.prepare('DELETE FROM import_rows WHERE batch_id = ?').run(batchId);

  return {
    committed: txs.length,
    created,
    rules_skipped: rulesSkipped,
    normalised_types: normalisedTypes,
    transactions: txs.map((t) => t.id),
  };
}
