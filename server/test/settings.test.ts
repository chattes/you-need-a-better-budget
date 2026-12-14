import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeApp, makeTestDb, putJson, type TestDb } from './helpers.ts';

const DIST = '/nonexistent-dist-for-api-tests';

describe('settings routes', () => {
  let t: TestDb;
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    t = makeTestDb();
    app = makeApp(t.db, DIST);
  });

  afterEach(() => {
    t.close();
  });

  it('refuses a key that is not on the allow-list with 404 unknown_setting', async () => {
    const get = await app.request('/api/settings/secret_thing');
    expect(get.status).toBe(404);
    expect(((await get.json()) as { error: { code: string } }).error.code).toBe('unknown_setting');

    const put = await putJson(app, '/api/settings/secret_thing', { value: 'x' });
    expect(put.status).toBe(404);
  });

  it('returns null for an allowed key that was never set', async () => {
    const res = await app.request('/api/settings/first_run_done');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ key: 'first_run_done', value: null, updated_at: null });
  });

  it('stores and returns an allowed value', async () => {
    const put = await putJson(app, '/api/settings/ui_prefs', { value: '{"theme":"light"}' });
    expect(put.status).toBe(200);
    const body = (await put.json()) as { key: string; value: string; updated_at: string };
    expect(body.value).toBe('{"theme":"light"}');
    expect(typeof body.updated_at).toBe('string');

    const get = (await (await app.request('/api/settings/ui_prefs')).json()) as { value: string };
    expect(get.value).toBe('{"theme":"light"}');
  });

  it('refuses a value over 4 KB', async () => {
    const res = await putJson(app, '/api/settings/ui_prefs', { value: 'a'.repeat(5000) });
    expect(res.status).toBe(400);
  });
});
