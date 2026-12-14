import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  ENTITY_NAMES,
  MONEY_FIELDS,
  getStoredUpdatedAt,
  pullRows,
  upsertRow,
  type EntityName,
  type PullCursor,
  type PullRow,
} from '../db/entities.ts';
import { decideMerge } from './lww.ts';

const EPOCH = '1970-01-01T00:00:00.000Z';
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

function encodeCursor(row: PullRow): string {
  return Buffer.from(JSON.stringify([row.updated_at, row.entity, row.id]), 'utf8').toString('base64url');
}

function decodeCursor(text: string): PullCursor | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
    if (
      Array.isArray(parsed) &&
      parsed.length === 3 &&
      parsed.every((part) => typeof part === 'string') &&
      isoTime.safeParse(parsed[0]).success &&
      (ENTITY_NAMES as readonly string[]).includes(parsed[1] as string)
    ) {
      return { updated_at: parsed[0] as string, entity: parsed[1] as string, id: parsed[2] as string };
    }
    return null;
  } catch {
    return null;
  }
}

export function syncRoutes(db: DatabaseSync): Hono {
  const routes = new Hono();

  routes.get('/pull', (c) => {
    const sinceText = c.req.query('since') ?? EPOCH;
    if (!isoTime.safeParse(sinceText).success) {
      return c.json({ error: { code: 'invalid_input', message: 'since must be an ISO-8601 UTC time.' } }, 400);
    }

    const limitText = c.req.query('limit') ?? String(DEFAULT_PULL_LIMIT);
    const limit = Number(limitText);
    if (!/^\d+$/.test(limitText) || limit < 1 || limit > MAX_PULL_LIMIT) {
      return c.json({ error: { code: 'invalid_input', message: `limit must be from 1 to ${MAX_PULL_LIMIT}.` } }, 400);
    }

    const cursorText = c.req.query('cursor');
    let after: PullCursor | null = null;
    if (cursorText) {
      after = decodeCursor(cursorText);
      if (!after) {
        return c.json({ error: { code: 'invalid_input', message: 'cursor is not valid.' } }, 400);
      }
    }

    const since = new Date(sinceText).toISOString();
    const { rows, hasMore } = pullRows(db, { since, after, limit });
    const changes = rows.map((row) => ({
      entity: row.entity,
      id: row.id,
      operation: row.deleted_at ? 'delete' : 'upsert',
      data: JSON.parse(row.data) as Record<string, unknown>,
      updated_at: row.updated_at,
    }));
    const last = rows[rows.length - 1];
    const nextCursor = hasMore && last ? encodeCursor(last) : null;

    return c.json({ changes, next_cursor: nextCursor, server_time: new Date().toISOString() });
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

    // One transaction per batch: every change in the batch is applied, or none are.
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
