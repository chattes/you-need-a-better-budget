import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

/** Allow-list from plan section 5.3. Any other key is refused with 404. */
export const SETTING_KEYS = ['last_synced_at', 'ui_prefs', 'first_run_done'] as const;
const MAX_VALUE_BYTES = 4 * 1024;

const PutSchema = z.object({ value: z.string() });

interface SettingRow {
  key: string;
  value: string;
  updated_at: string;
}

function readSetting(db: DatabaseSync, key: string) {
  const row = db.prepare('SELECT key, value, updated_at FROM settings WHERE key = ?').get(key) as
    | SettingRow
    | undefined;
  return {
    key,
    value: row ? row.value : null,
    updated_at: row ? row.updated_at : null,
  };
}

export function settingsRoutes(db: DatabaseSync): Hono {
  const routes = new Hono();

  routes.get('/:key', (c) => {
    const key = c.req.param('key');
    if (!(SETTING_KEYS as readonly string[]).includes(key)) {
      return c.json({ error: { code: 'unknown_setting', message: 'That setting is not allowed.' } }, 404);
    }
    return c.json(readSetting(db, key));
  });

  routes.put('/:key', bodyLimit({ maxSize: 16 * 1024 }), async (c) => {
    const key = c.req.param('key');
    if (!(SETTING_KEYS as readonly string[]).includes(key)) {
      return c.json({ error: { code: 'unknown_setting', message: 'That setting is not allowed.' } }, 404);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: 'invalid_input', message: 'Body must be JSON.' } }, 400);
    }
    const parsed = PutSchema.safeParse(body);
    if (!parsed.success || Buffer.byteLength(parsed.data.value, 'utf8') > MAX_VALUE_BYTES) {
      return c.json(
        { error: { code: 'invalid_input', message: 'Body needs a string value of at most 4 KB.' } },
        400,
      );
    }

    db.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(key, parsed.data.value, new Date().toISOString());

    return c.json(readSetting(db, key));
  });

  return routes;
}
