import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  ENTITY_NAMES,
  MONEY_FIELDS,
  currentRev,
  getStoredUpdatedAt,
  pullRows,
  upsertRow,
  type EntityName,
} from '../db/entities.ts';
import { decideMerge } from './lww.ts';

const MAX_PUSH_CHANGES = 500;
const MAX_PULL_LIMIT = 1000;
const DEFAULT_PULL_LIMIT = 500;

const isoTime = z.iso.datetime();

const ChangeSchema = z.object({
  entity: z.enum(ENTITY_NAMES),
  id: z.uuid(),
  operation: z.enum(['upsert', 'delete']),
  data: z.record(z.string(), z.unknown()),
  updated_at: isoTime,
});

const PushSchema = z.object({
  device_id: z.string().trim().min(1).max(200),
  changes: z.array(z.unknown()).max(MAX_PUSH_CHANGES),
});

type ParsedChange = z.infer<typeof ChangeSchema>;

interface PushResult {
  entity: string | null;
  id: string | null;
  status: 'applied' | 'skipped' | 'invalid';
  reason?: string;
}

/** Checks the domain rules Zod cannot express per entity. Returns a plain reason, or null when fine. */
function domainProblem(entity: EntityName, change: ParsedChange): string | null {
  const data = change.data;

  for (const field of MONEY_FIELDS[entity]) {
    const value = data[field];
    if (value !== undefined && value !== null && !Number.isSafeInteger(value)) {
      return `${field} must be a whole number of cents.`;
    }
  }

  if (data.id !== undefined && data.id !== change.id) {
    return 'data.id does not match id.';
  }

  if (data.created_at !== undefined && !isoTime.safeParse(data.created_at).success) {
    return 'created_at must be an ISO-8601 UTC time.';
  }

  const deleted = data.deleted_at;
  if (deleted !== undefined && deleted !== null && !isoTime.safeParse(deleted).success) {
    return 'deleted_at must be an ISO-8601 UTC time or null.';
  }
  if (change.operation === 'delete' && (deleted === undefined || deleted === null)) {
    return 'A delete needs deleted_at.';
  }
  return null;
}

function applyOne(db: DatabaseSync, raw: unknown): PushResult {
  const shape = ChangeSchema.safeParse(raw);
  if (!shape.success) {
    const record = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
    const issue = shape.error.issues[0];
    return {
      entity: typeof record.entity === 'string' ? record.entity : null,
      id: typeof record.id === 'string' ? record.id : null,
      status: 'invalid',
      reason: `${issue?.path.join('.') || 'change'}: ${issue?.message ?? 'invalid'}`,
    };
  }

  const change = shape.data;
  const problem = domainProblem(change.entity, change);
  if (problem) {
    return { entity: change.entity, id: change.id, status: 'invalid', reason: problem };
  }

  const updatedAt = new Date(change.updated_at).toISOString();
  const deletedAt =
    change.data.deleted_at === undefined || change.data.deleted_at === null
      ? null
      : new Date(String(change.data.deleted_at)).toISOString();

  const stored = getStoredUpdatedAt(db, change.entity, change.id);
  if (decideMerge(stored, updatedAt) === 'skip') {
    return { entity: change.entity, id: change.id, status: 'skipped' };
  }

  // The server writes data and the sync columns from one object, so they cannot drift apart.
  const data = JSON.stringify({ ...change.data, id: change.id, updated_at: updatedAt, deleted_at: deletedAt });
  const written = upsertRow(db, change.entity, { id: change.id, data, updated_at: updatedAt, deleted_at: deletedAt });
  return { entity: change.entity, id: change.id, status: written ? 'applied' : 'skipped' };
}

/** Opaque cursor: the rev of the last row on the page. */
function encodeCursor(rev: number): string {
  return Buffer.from(JSON.stringify({ rev }), 'utf8').toString('base64url');
}

function decodeCursor(text: string): number | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
    const rev = typeof parsed === 'object' && parsed !== null ? (parsed as { rev?: unknown }).rev : undefined;
    return Number.isSafeInteger(rev) && (rev as number) >= 0 ? (rev as number) : null;
  } catch {
    return null;
  }
}

export function syncRoutes(db: DatabaseSync): Hono {
  const routes = new Hono();

  routes.get('/pull', (c) => {
    const sinceText = c.req.query('since_rev') ?? '0';
    const sinceRev = Number(sinceText);
    if (!/^\d+$/.test(sinceText) || !Number.isSafeInteger(sinceRev)) {
      return c.json({ error: { code: 'invalid_input', message: 'since_rev must be a whole number, 0 or more.' } }, 400);
    }

    const limitText = c.req.query('limit') ?? String(DEFAULT_PULL_LIMIT);
    const limit = Number(limitText);
    if (!/^\d+$/.test(limitText) || limit < 1 || limit > MAX_PULL_LIMIT) {
      return c.json({ error: { code: 'invalid_input', message: `limit must be from 1 to ${MAX_PULL_LIMIT}.` } }, 400);
    }

    // A cursor, when present, replaces since_rev for the rest of the pages.
    const cursorText = c.req.query('cursor');
    let afterRev = sinceRev;
    if (cursorText) {
      const cursorRev = decodeCursor(cursorText);
      if (cursorRev === null) {
        return c.json({ error: { code: 'invalid_input', message: 'cursor is not valid.' } }, 400);
      }
      afterRev = cursorRev;
    }

    // Read the counter first. Every row with rev <= server_rev is already committed.
    const serverRev = currentRev(db);
    const { rows, hasMore } = pullRows(db, { afterRev, limit });
    const changes = rows.map((row) => ({
      entity: row.entity,
      id: row.id,
      operation: row.deleted_at ? 'delete' : 'upsert',
      data: JSON.parse(row.data) as Record<string, unknown>,
      updated_at: row.updated_at,
      rev: row.rev,
    }));
    const last = rows[rows.length - 1];
    const nextCursor = hasMore && last ? encodeCursor(last.rev) : null;

    return c.json({ changes, next_cursor: nextCursor, server_rev: serverRev });
  });

  routes.post('/push', bodyLimit({ maxSize: 5 * 1024 * 1024 }), async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: 'invalid_input', message: 'Body must be JSON.' } }, 400);
    }

    const parsed = PushSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: { code: 'invalid_input', message: `Body needs device_id and at most ${MAX_PUSH_CHANGES} changes.` } },
        400,
      );
    }

    // One transaction per batch. An invalid change gets its own 'invalid' result and is not written;
    // the other changes in the batch are committed together. Only a thrown error rolls back the whole batch.
    const results: PushResult[] = [];
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const raw of parsed.data.changes) {
        results.push(applyOne(db, raw));
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    return c.json({ results, server_time: new Date().toISOString() });
  });

  return routes;
}
