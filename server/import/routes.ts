// /api/import routes (plan 5.5, 5.8). Upload, poll, rows, edit, approve, commit, cancel.
import { payeeNameFor } from '../../shared/payee.ts';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { getProviderSettings } from '../llm/config.ts';
import { ProviderError, type ChatProvider, type FetchLike, type ProviderSettings, createProvider } from '../llm/providers.ts';
import { dailyUsed, dayKey, type ImportCaps } from './caps.ts';
import { categorizeBatch, loadCategoryList, ROW_TYPES, type Proposal } from './categorize.ts';
import { CommitBody, CommitError, SORTING_STILL_RUNNING, commitBatch } from './commit.ts';
import {
  DEFAULT_ROW_LIMITS,
  TOO_MANY_ROWS_MESSAGE,
  TooManyRowsError,
  createBatch,
  type RowLimits,
  type UploadFile,
} from './pipeline.ts';
import { sanitizeLabel, sniffFile } from './sniff.ts';

export { MAX_ROWS_PER_BATCH, MAX_ROWS_PER_FILE } from './pipeline.ts';

export const MAX_FILES = 20;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 25 * 1024 * 1024;
const BODY_OVERHEAD = 256 * 1024;

export interface ImportDeps {
  db: DatabaseSync;
  kek: Buffer;
  now: () => Date;
  caps: ImportCaps;
  /** Row caps for uploads. Defaults to the production limits. */
  limits?: RowLimits;
  fetch?: FetchLike;
  /** Replaces the real provider. Tests use the mock. */
  providerFactory?: (settings: ProviderSettings) => ChatProvider;
}

const uuid = z.uuid();
const RowStatus = z.enum(['pending', 'approved', 'skipped']);

const RowPatch = z
  .object({
    status: RowStatus.optional(),
    payee_clean: z.string().trim().min(1).max(200).optional(),
    category_id: z.uuid().nullable().optional(),
    type: z.enum(ROW_TYPES).optional(),
    tags: z.array(z.uuid()).max(50).optional(),
    remember: z.boolean().optional(),
  })
  .strict();

const ApproveBody = z.union([
  z.object({ all_pending: z.literal(true) }).strict(),
  z.object({ row_ids: z.array(z.uuid()).max(5000) }).strict(),
]);

type ErrorStatus = 400 | 404 | 409 | 413 | 429;

function fail(c: Context, status: ErrorStatus, code: string, message: string) {
  return c.json({ error: { code, message } }, status);
}

function parseIntParam(text: string | undefined, fallback: number, min: number, max: number): number | null {
  if (text === undefined || text === '') return fallback;
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  return n >= min && n <= max ? n : null;
}

interface BatchRow {
  id: string;
  status: string;
  default_account_id: string | null;
  row_count: number;
  ai_input_tokens: number;
  ai_output_tokens: number;
}

function findBatch(db: DatabaseSync, id: string): BatchRow | undefined {
  return db
    .prepare('SELECT id, status, default_account_id, row_count, ai_input_tokens, ai_output_tokens FROM import_batches WHERE id = ?')
    .get(id) as
    | BatchRow
    | undefined;
}

function rowView(r: Record<string, unknown>) {
  return {
    id: String(r.id),
    source_file: String(r.source_file),
    row_no: Number(r.row_no),
    date: String(r.date),
    amount_cents: Number(r.amount_cents),
    description_raw: String(r.description_raw),
    payee_clean: String(r.payee_clean),
    payee_name: payeeNameFor(String(r.description_raw), String(r.payee_clean)),
    is_duplicate: Number(r.is_duplicate) === 1,
    decided_by: String(r.decided_by),
    proposal: JSON.parse(String(r.proposal_json)) as Proposal,
    status: String(r.status),
    account_id: r.account_id === null ? null : String(r.account_id),
  };
}

/** Batches being categorised right now. One categorise job per batch at a time. */
const running = new Set<string>();

/** Live category ids, for PATCH. */
function liveCategoryIds(db: DatabaseSync): Set<string> {
  return new Set(loadCategoryList(db).map((c) => c.id));
}

export function importRoutes(deps: ImportDeps): Hono {
  const routes = new Hono();
  const { db } = deps;
  const makeProvider = deps.providerFactory ?? ((s: ProviderSettings) => createProvider(s, { fetch: deps.fetch }));

  function resolveProvider(): ChatProvider | null {
    const settings = getProviderSettings(db, deps.kek);
    return settings ? makeProvider(settings) : null;
  }

  routes.post(
    '/batches',
    bodyLimit({
      maxSize: MAX_TOTAL_BYTES + BODY_OVERHEAD,
      onError: (c) => fail(c, 413, 'invalid_input', 'Upload is too large. Limit is 25 MB in total.'),
    }),
    async (c) => {
      let body: Record<string, unknown>;
      try {
        body = (await c.req.parseBody({ all: true })) as Record<string, unknown>;
      } catch {
        return fail(c, 400, 'invalid_input', 'Body must be a multipart form.');
      }

      const raw = [...toList(body.files), ...toList(body['files[]'])];
      const entries = raw.filter((v): v is File => typeof v !== 'string');
      if (entries.length === 0) return fail(c, 400, 'invalid_input', 'Choose at least one file.');
      if (entries.length > MAX_FILES) return fail(c, 400, 'invalid_input', `At most ${MAX_FILES} files per upload.`);

      let total = 0;
      for (const f of entries) {
        if (f.size > MAX_FILE_BYTES) return fail(c, 413, 'invalid_input', 'A file is too large. Limit is 10 MB per file.');
        total += f.size;
      }
      if (total > MAX_TOTAL_BYTES) return fail(c, 413, 'invalid_input', 'Upload is too large. Limit is 25 MB in total.');

      const defaultRaw = typeof body.default_account_id === 'string' ? body.default_account_id : '';
      let defaultAccountId: string | null = null;
      if (defaultRaw) {
        if (!uuid.safeParse(defaultRaw).success) return fail(c, 400, 'invalid_input', 'The chosen account id is not valid.');
        const exists = db.prepare('SELECT 1 FROM accounts WHERE id = ? AND deleted_at IS NULL').get(defaultRaw);
        if (!exists) return fail(c, 400, 'invalid_input', 'That account was not found. Pick another account.');
        defaultAccountId = defaultRaw;
      }

      const files: UploadFile[] = [];
      for (const f of entries) {
        const label = sanitizeLabel(f.name);
        const bytes = new Uint8Array(await f.arrayBuffer());
        const sniffed = sniffFile(label, bytes);
        if (!sniffed.ok) {
          files.push({ label, kind: 'csv', bytes, text: null, rejectReason: sniffed.reason });
        } else {
          files.push({ label, kind: sniffed.kind, bytes, text: sniffed.text });
        }
      }
      if (files.every((f) => f.rejectReason)) {
        return fail(c, 400, 'invalid_input', `None of the files could be read. ${files[0]?.rejectReason ?? ''}`.trim());
      }

      try {
        const result = await createBatch(
          { db, now: deps.now(), caps: deps.caps, provider: resolveProvider(), limits: deps.limits ?? DEFAULT_ROW_LIMITS },
          files,
          defaultAccountId,
        );
        return c.json(result, 201);
      } catch (err) {
        if (err instanceof TooManyRowsError) return fail(c, 413, 'invalid_input', TOO_MANY_ROWS_MESSAGE);
        throw err;
      }
    },
  );

  routes.get('/batches/:id', (c) => {
    const batch = findBatch(db, c.req.param('id'));
    if (!batch) return fail(c, 404, 'not_found', 'No such import batch.');
    const dupes = db
      .prepare('SELECT COUNT(*) AS n FROM import_rows WHERE batch_id = ? AND is_duplicate = 1')
      .get(batch.id);
    return c.json({
      id: batch.id,
      status: batch.status,
      /** The one account for this whole import (null = none chosen, e.g. an API upload). The page restores it on Continue. */
      default_account_id: batch.default_account_id ?? null,
      row_count: Number(batch.row_count),
      duplicate_count: Number(dupes?.n ?? 0),
      ai: {
        input_tokens: Number(batch.ai_input_tokens),
        output_tokens: Number(batch.ai_output_tokens),
        cap_tokens: deps.caps.maxInputTokens,
        cap_reached: Number(batch.ai_input_tokens) >= deps.caps.maxInputTokens,
      },
    });
  });

  // Set the one account for the whole batch. Used when a restored batch's account was deleted: the user picks again.
  // Every row of the batch moves to it, so no row is left without an account at commit.
  routes.patch(
    '/batches/:id',
    bodyLimit({ maxSize: 4 * 1024, onError: (c) => fail(c, 413, 'invalid_input', 'Body is too large.') }),
    async (c) => {
      const id = c.req.param('id');
      const batch = findBatch(db, id);
      if (!batch) return fail(c, 404, 'not_found', 'No such import batch.');
      if (batch.status !== 'parsed' && batch.status !== 'ready') {
        return fail(c, 409, 'conflict', 'This import can no longer change its account.');
      }
      if (running.has(id)) return fail(c, 409, 'conflict', SORTING_STILL_RUNNING);
      let json: unknown;
      try {
        json = await c.req.json();
      } catch {
        return fail(c, 400, 'invalid_input', 'Body must be JSON.');
      }
      const chosen = z.object({ default_account_id: uuid }).safeParse(json);
      if (!chosen.success) return fail(c, 400, 'invalid_input', 'The chosen account id is not valid.');
      const exists = db.prepare('SELECT 1 FROM accounts WHERE id = ? AND deleted_at IS NULL').get(chosen.data.default_account_id);
      if (!exists) return fail(c, 400, 'invalid_input', 'That account was not found. Pick another account.');
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('UPDATE import_rows SET account_id = ? WHERE batch_id = ?').run(chosen.data.default_account_id, id);
        db.prepare('UPDATE import_batches SET default_account_id = ?, updated_at = ? WHERE id = ?').run(
          chosen.data.default_account_id,
          deps.now().toISOString(),
          id,
        );
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      return c.json({ id, default_account_id: chosen.data.default_account_id });
    },
  );

  routes.post('/batches/:id/categorize', (c) => {
    const id = c.req.param('id');
    const batch = findBatch(db, id);
    if (!batch) return fail(c, 404, 'not_found', 'No such import batch.');
    if (batch.status === 'committed' || batch.status === 'cancelled') {
      return fail(c, 409, 'conflict', 'This batch is already committed or cancelled.');
    }
    if (running.has(id)) return fail(c, 409, 'conflict', 'This batch is already being categorised.');

    const provider = resolveProvider();
    const now = deps.now();
    if (provider && dailyUsed(db, dayKey(now)) >= deps.caps.dailyTokenCap) {
      return fail(c, 429, 'cap_reached', 'The daily AI limit is reached. Rules still work. Try again tomorrow.');
    }

    return streamSSE(c, async (stream) => {
      running.add(id);
      db.prepare("UPDATE import_batches SET status = 'categorizing', updated_at = ? WHERE id = ?").run(now.toISOString(), id);
      try {
        await categorizeBatch({
          db,
          batchId: id,
          now,
          caps: deps.caps,
          provider,
          emit: (event, data) => stream.writeSSE({ event, data: JSON.stringify(data) }),
        });
      } catch (err) {
        // Compare-and-set: a batch committed or cancelled meanwhile is not moved back.
        db.prepare("UPDATE import_batches SET status = 'parsed', updated_at = ? WHERE id = ? AND status = 'categorizing'").run(deps.now().toISOString(), id);
        // Fixed text only. Never the provider body, the key or row data.
        const code = err instanceof ProviderError ? err.code : 'provider_error';
        const message = err instanceof ProviderError ? err.message : 'The AI step failed. Rules were kept.';
        await stream.writeSSE({ event: 'error', data: JSON.stringify({ code, message }) });
        console.error('Import categorize failed:', err instanceof Error ? err.name : 'unknown');
      } finally {
        running.delete(id);
      }
    });
  });

  routes.get('/batches/:id/rows', (c) => {
    const id = c.req.param('id');
    if (!findBatch(db, id)) return fail(c, 404, 'not_found', 'No such import batch.');
    const statusText = c.req.query('status');
    if (statusText !== undefined && !RowStatus.safeParse(statusText).success) {
      return fail(c, 400, 'invalid_input', 'status must be pending, approved or skipped.');
    }
    const dupes = c.req.query('duplicates') ?? 'show';
    if (dupes !== 'hide' && dupes !== 'show') return fail(c, 400, 'invalid_input', 'duplicates must be hide or show.');
    const limit = parseIntParam(c.req.query('limit'), 200, 1, 500);
    const offset = parseIntParam(c.req.query('offset'), 0, 0, Number.MAX_SAFE_INTEGER);
    if (limit === null || offset === null) return fail(c, 400, 'invalid_input', 'limit must be 1 to 500 and offset 0 or more.');

    const where = ['batch_id = ?'];
    const args: Array<string | number> = [id];
    if (statusText) {
      where.push('status = ?');
      args.push(statusText);
    }
    if (dupes === 'hide') where.push('is_duplicate = 0');
    const clause = where.join(' AND ');
    const total = db.prepare(`SELECT COUNT(*) AS n FROM import_rows WHERE ${clause}`).get(...args);
    const rows = db
      .prepare(`SELECT * FROM import_rows WHERE ${clause} ORDER BY row_no LIMIT ? OFFSET ?`)
      .all(...args, limit, offset);
    return c.json({ rows: rows.map((r) => rowView(r)), total: Number(total?.n ?? 0) });
  });

  routes.patch(
    '/rows/:rowId',
    bodyLimit({ maxSize: 16 * 1024, onError: (c) => fail(c, 413, 'invalid_input', 'Body is too large.') }),
    async (c) => {
      const rowId = c.req.param('rowId');
      let json: unknown;
      try {
        json = await c.req.json();
      } catch {
        return fail(c, 400, 'invalid_input', 'Body must be JSON.');
      }
      // The batch status is read after the await and the writes below have no await, so nothing can start in between.
      const row = db
        .prepare(
          `SELECT r.*, b.status AS batch_status FROM import_rows r JOIN import_batches b ON b.id = r.batch_id WHERE r.id = ?`,
        )
        .get(rowId);
      if (!row) return fail(c, 404, 'not_found', 'No such row.');
      if (row.batch_status === 'committed' || row.batch_status === 'cancelled') {
        return fail(c, 409, 'conflict', 'This batch is already committed or cancelled.');
      }
      if (row.batch_status === 'categorizing') return fail(c, 409, 'conflict', SORTING_STILL_RUNNING);
      const patch = RowPatch.safeParse(json);
      if (!patch.success) return fail(c, 400, 'invalid_input', 'Body has a field that is not allowed or not valid.');
      const p = patch.data;

      if (p.status === 'approved' && Number(row.is_duplicate) === 1) {
        return fail(c, 409, 'conflict', 'Duplicates cannot be approved.');
      }
      if (p.category_id && !liveCategoryIds(db).has(p.category_id)) {
        return fail(c, 400, 'invalid_input', 'That category was not found. Pick another category.');
      }

      const proposal = JSON.parse(String(row.proposal_json)) as Proposal;
      // "Include anyway": a row left out as a move between own accounts comes back as a normal row.
      // kept_by_user stops the next categorise run from pairing it again.
      if (p.status === 'pending' && String(row.status) === 'skipped' && proposal.internal_pair === true) {
        delete proposal.internal_pair;
        delete proposal.pair_id;
        delete proposal.skip_reason;
        proposal.kept_by_user = true;
      }
      let decidedBy = String(row.decided_by);
      if (p.category_id !== undefined) {
        proposal.category_id = p.category_id;
        decidedBy = 'user';
      }
      if (p.type !== undefined) proposal.type = p.type;
      if (p.tags !== undefined) proposal.tags = p.tags;
      if (p.remember !== undefined) proposal.remember = p.remember;
      db.prepare('UPDATE import_rows SET status = ?, payee_clean = ?, decided_by = ?, proposal_json = ? WHERE id = ?').run(
        p.status ?? String(row.status),
        p.payee_clean ?? String(row.payee_clean),
        decidedBy,
        JSON.stringify(proposal),
        rowId,
      );
      const updated = db.prepare('SELECT * FROM import_rows WHERE id = ?').get(rowId);
      return c.json(rowView(updated!));
    },
  );

  routes.post(
    '/batches/:id/approve',
    bodyLimit({ maxSize: 512 * 1024, onError: (c) => fail(c, 413, 'invalid_input', 'Body is too large.') }),
    async (c) => {
      const id = c.req.param('id');
      let json: unknown;
      try {
        json = await c.req.json();
      } catch {
        return fail(c, 400, 'invalid_input', 'Body must be JSON.');
      }
      const batch = findBatch(db, id);
      if (!batch) return fail(c, 404, 'not_found', 'No such import batch.');
      if (batch.status === 'committed' || batch.status === 'cancelled') {
        return fail(c, 409, 'conflict', 'This batch is already committed or cancelled.');
      }
      if (batch.status === 'categorizing') return fail(c, 409, 'conflict', SORTING_STILL_RUNNING);
      const body = ApproveBody.safeParse(json);
      if (!body.success) return fail(c, 400, 'invalid_input', 'Send all pending rows, or a list of row ids to approve.');

      let approved = 0;
      if ('all_pending' in body.data) {
        approved = Number(
          db
            .prepare("UPDATE import_rows SET status = 'approved' WHERE batch_id = ? AND status = 'pending' AND is_duplicate = 0")
            .run(id).changes,
        );
      } else {
        const stmt = db.prepare(
          "UPDATE import_rows SET status = 'approved' WHERE id = ? AND batch_id = ? AND status = 'pending' AND is_duplicate = 0",
        );
        for (const rowId of body.data.row_ids) approved += Number(stmt.run(rowId, id).changes);
      }
      return c.json({ approved });
    },
  );

  routes.post(
    '/batches/:id/commit',
    bodyLimit({ maxSize: 256 * 1024, onError: (c) => fail(c, 413, 'invalid_input', 'Body is too large.') }),
    async (c) => {
      const id = c.req.param('id');
      let json: unknown = {};
      const text = await c.req.text();
      if (text.trim() !== '') {
        try {
          json = JSON.parse(text);
        } catch {
          return fail(c, 400, 'invalid_input', 'Body must be JSON.');
        }
      }
      const body = CommitBody.safeParse(json);
      if (!body.success) return fail(c, 400, 'invalid_input', 'Body has a field that is not valid.');
      try {
        const result = commitBatch(db, id, body.data, deps.now());
        return c.json(result);
      } catch (err) {
        if (err instanceof CommitError) return fail(c, err.status as ErrorStatus, err.code, err.message);
        throw err;
      }
    },
  );

  routes.delete('/batches/:id', (c) => {
    const id = c.req.param('id');
    const batch = findBatch(db, id);
    if (!batch) return fail(c, 404, 'not_found', 'No such import batch.');
    if (batch.status === 'committed') return fail(c, 409, 'conflict', 'A committed batch cannot be cancelled.');
    if (running.has(id)) return fail(c, 409, 'conflict', 'This batch is being categorised. Try again in a moment.');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM import_rows WHERE batch_id = ?').run(id);
      db.prepare("UPDATE import_batches SET status = 'cancelled', updated_at = ? WHERE id = ?").run(deps.now().toISOString(), id);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return c.json({ cancelled: true });
  });

  return routes;
}

function toList(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

