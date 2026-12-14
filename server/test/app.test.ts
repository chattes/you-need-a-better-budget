import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeApp, makeTestDb, type TestDb } from './helpers.ts';

const DIST = '/nonexistent-dist-for-api-tests';

describe('health, state and login guard', () => {
  let t: TestDb;

  beforeEach(() => {
    t = makeTestDb();
  });

  afterEach(() => {
    t.close();
  });

  it('GET /api/health reports ok and schema version 5', async () => {
    const body = (await (await makeApp(t.db, DIST).request('/api/health')).json()) as {
      ok: boolean;
      schema_version: number;
      server_time: string;
    };
    expect(body.ok).toBe(true);
    expect(body.schema_version).toBe(5);
    expect(Number.isNaN(Date.parse(body.server_time))).toBe(false);
  });

  it('GET /api/state reports no login, no AI key and no sample data', async () => {
    const body = await (await makeApp(t.db, DIST).request('/api/state')).json();
    expect(body).toEqual({
      auth_required: false,
      llm: { configured: false, provider: null, model: null, key_last4: null, usable: false },
      sample_active: false,
    });
  });

  it('with auth required, API calls are refused but /api/health still answers', async () => {
    const locked = makeApp(t.db, DIST, true);
    expect((await locked.request('/api/state')).status).toBe(401);
    expect((await locked.request('/api/health')).status).toBe(200);
  });
});
