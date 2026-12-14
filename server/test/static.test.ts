import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeApp, makeTestDb } from './helpers.ts';

const INDEX_HTML = '<!doctype html><html><body>synthetic app shell</body></html>';

describe('static serving and SPA fallback', () => {
  let dist: string;
  let t: ReturnType<typeof makeTestDb>;
  let app: ReturnType<typeof makeApp>;

  beforeAll(() => {
    dist = mkdtempSync(join(tmpdir(), 'ynbb-dist-'));
    mkdirSync(join(dist, 'assets'));
    writeFileSync(join(dist, 'index.html'), INDEX_HTML);
    writeFileSync(join(dist, 'assets', 'app.js'), 'console.log("synthetic");');
    t = makeTestDb();
    app = makeApp(t.db, dist);
  });

  afterAll(() => {
    t.close();
    rmSync(dist, { recursive: true, force: true });
  });

  it('serves index.html at /', async () => {
    const res = await app.request('/');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text()).toBe(INDEX_HTML);
  });

  it('falls back to index.html for an app route such as /budget', async () => {
    const res = await app.request('/budget');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(INDEX_HTML);
  });

  it('serves a real built file with its content type', async () => {
    const res = await app.request('/assets/app.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/javascript');
  });

  it('returns a JSON 404 for an unknown /api route', async () => {
    const res = await app.request('/api/unknown');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual({ error: { code: 'not_found', message: 'No such API route.' } });
  });

  it('never reads a file outside dist/ (encoded traversal gets the index)', async () => {
    const res = await app.request('/%2e%2e/%2e%2e/etc/passwd');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(INDEX_HTML);
  });

  it('blocks /..%2f..%2fpackage.json traversal', async () => {
    const res = await app.request('/..%2f..%2fpackage.json');
    expect([200, 404]).toContain(res.status);
    const body = await res.text();
    expect(body).not.toContain('you-need-a-better-budget');
  });

  it('blocks /../package.json traversal', async () => {
    const res = await app.request('/../package.json');
    expect([200, 404]).toContain(res.status);
    const body = await res.text();
    expect(body).not.toContain('you-need-a-better-budget');
  });

  it('blocks /%2e%2e/package.json traversal', async () => {
    const res = await app.request('/%2e%2e/package.json');
    expect([200, 404]).toContain(res.status);
    const body = await res.text();
    expect(body).not.toContain('you-need-a-better-budget');
  });

  it('blocks /%2e%2e%2f%2e%2e%2fpackage.json traversal', async () => {
    const res = await app.request('/%2e%2e%2f%2e%2e%2fpackage.json');
    expect([200, 404]).toContain(res.status);
    const body = await res.text();
    expect(body).not.toContain('you-need-a-better-budget');
  });

  it('sends the security headers from plan section 11a', async () => {
    const res = await app.request('/');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('says the app is not built when dist/index.html is missing', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'ynbb-empty-'));
    const bare = makeApp(t.db, empty);
    const res = await bare.request('/');
    expect(res.status).toBe(503);
    rmSync(empty, { recursive: true, force: true });
  });
});
