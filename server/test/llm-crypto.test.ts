import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config.ts';
import { kekFromAppSecret, openSecret, resolveKek, sealSecret } from '../llm/crypto.ts';

const FAKE_KEY = 'test-key-0000-abcd';
const APP_SECRET = 'test-app-secret-for-tests-only-0123';

describe('AES-256-GCM seal and open', () => {
  const kek = kekFromAppSecret(APP_SECRET);

  it('round-trips the text', () => {
    const sealed = sealSecret(FAKE_KEY, kek);
    expect(openSecret(sealed, kek)).toBe(FAKE_KEY);
    expect(sealed.iv.length).toBe(12);
    expect(sealed.tag.length).toBe(16);
    expect(sealed.ciphertext.includes(Buffer.from(FAKE_KEY))).toBe(false);
  });

  it('fails when the ciphertext is changed', () => {
    const sealed = sealSecret(FAKE_KEY, kek);
    const bad = Buffer.from(sealed.ciphertext);
    bad[0] = (bad[0] ?? 0) ^ 0x01;
    expect(() => openSecret({ ...sealed, ciphertext: bad }, kek)).toThrow('The saved AI key cannot be opened.');
  });

  it('fails when the tag is changed', () => {
    const sealed = sealSecret(FAKE_KEY, kek);
    const bad = Buffer.from(sealed.tag);
    bad[15] = (bad[15] ?? 0) ^ 0xff;
    expect(() => openSecret({ ...sealed, tag: bad }, kek)).toThrow('The saved AI key cannot be opened.');
  });

  it('fails with the wrong key-encryption key', () => {
    const sealed = sealSecret(FAKE_KEY, kek);
    const other = kekFromAppSecret('a-different-app-secret-0123456789');
    expect(() => openSecret(sealed, other)).toThrow('The saved AI key cannot be opened.');
  });

  it('uses a new IV for every seal, so the same text gives different bytes', () => {
    const a = sealSecret(FAKE_KEY, kek);
    const b = sealSecret(FAKE_KEY, kek);
    expect(a.iv.equals(b.iv)).toBe(false);
    expect(a.ciphertext.equals(b.ciphertext)).toBe(false);
  });
});

describe('key-encryption key sources', () => {
  let dir: string;
  const warn = vi.fn();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ynbb-kek-'));
    warn.mockClear();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates app.key with mode 0600 on first use and reuses it', () => {
    const first = resolveKek({ dataDir: dir, warn });
    const file = join(dir, 'app.key');
    expect(first.length).toBe(32);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const second = resolveKek({ dataDir: dir, warn });
    expect(second.equals(first)).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns when an existing app.key is readable by others, and does not print its bytes', () => {
    resolveKek({ dataDir: dir, warn });
    const file = join(dir, 'app.key');
    chmodSync(file, 0o644);
    resolveKek({ dataDir: dir, warn });
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0]?.[0]);
    expect(message).toContain('644');
    expect(message).not.toContain(readFileSync(file).toString('hex'));
  });

  it('uses APP_SECRET when set and writes no app.key file', () => {
    const kek = resolveKek({ appSecret: APP_SECRET, dataDir: dir, warn });
    expect(kek.equals(kekFromAppSecret(APP_SECRET))).toBe(true);
    expect(() => statSync(join(dir, 'app.key'))).toThrow();
  });

  it('refuses an APP_SECRET shorter than 32 characters, with a plain message that does not echo it', () => {
    const short = 'short-secret-123';
    let message = '';
    try {
      loadConfig({ APP_SECRET: short });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe('APP_SECRET must be at least 32 characters.');
    expect(message).not.toContain(short);
  });

  it('accepts an APP_SECRET of 32 characters that are not all the same', () => {
    // Was 'x' repeated 32 times. One repeated character is refused now (config.test.ts).
    const secret = 'abcdefghijklmnopqrstuvwxyz012345';
    expect(loadConfig({ APP_SECRET: secret }).appSecret).toBe(secret);
  });
});
