import { describe, expect, it } from 'vitest';
import { LOGIN_NOT_BUILT_MESSAGE, assertCanStart, loadConfig } from '../config.ts';

describe('loadConfig', () => {
  it('uses the defaults when no env is set', () => {
    const config = loadConfig({});
    expect(config).toEqual({
      host: '127.0.0.1',
      port: 8787,
      dataDir: './data',
      authRequired: false,
      exposedToNetwork: false,
      allowedHosts: [],
    });
  });

  it('reads ALLOWED_HOSTS as a comma list of host names, port ignored', () => {
    expect(loadConfig({ ALLOWED_HOSTS: 'ynbb.lan, 192.168.1.10:8787,' }).allowedHosts).toEqual(['ynbb.lan', '192.168.1.10']);
    expect(loadConfig({ ALLOWED_HOSTS: '' }).allowedHosts).toEqual([]);
  });

  it('refuses an ALLOWED_HOSTS entry that is not a host name, without echoing it', () => {
    expect(() => loadConfig({ ALLOWED_HOSTS: 'bad host!' })).toThrow('ALLOWED_HOSTS must be a comma list of host names');
  });

  it('treats an empty APP_SECRET as not set, as Docker Compose passes it', () => {
    expect(loadConfig({ APP_SECRET: '' }).appSecret).toBeUndefined();
  });

  it('refuses an APP_SECRET made of one repeated character, and one shorter than 32', () => {
    expect(() => loadConfig({ APP_SECRET: 'x'.repeat(40) })).toThrow('APP_SECRET must not be one repeated character');
    expect(() => loadConfig({ APP_SECRET: 'x'.repeat(31) })).toThrow('APP_SECRET must be at least 32 characters.');
    expect(loadConfig({ APP_SECRET: `abc${'x'.repeat(40)}` }).appSecret).toBeDefined();
  });

  it('flags a non-loopback HOST as exposed to the network', () => {
    expect(loadConfig({ HOST: '0.0.0.0' }).exposedToNetwork).toBe(true);
    expect(loadConfig({ HOST: 'localhost' }).exposedToNetwork).toBe(false);
  });

  it('reads PORT and DATA_DIR', () => {
    const config = loadConfig({ PORT: '8080', DATA_DIR: '/data' });
    expect(config.port).toBe(8080);
    expect(config.dataDir).toBe('/data');
  });

  it('refuses a bad PORT', () => {
    expect(() => loadConfig({ PORT: 'abc' })).toThrow('PORT must be');
    expect(() => loadConfig({ PORT: '70000' })).toThrow('PORT must be');
  });

  it('refuses AUTH_REQUIRED values other than true or false', () => {
    expect(() => loadConfig({ AUTH_REQUIRED: 'yes' })).toThrow('AUTH_REQUIRED must be true or false.');
  });

  it('AUTH_REQUIRED=true makes the server refuse to start', () => {
    const config = loadConfig({ AUTH_REQUIRED: 'true' });
    expect(config.authRequired).toBe(true);
    expect(() => assertCanStart(config)).toThrow(LOGIN_NOT_BUILT_MESSAGE);
    expect(LOGIN_NOT_BUILT_MESSAGE).toBe('Login is not built yet. See docs/plan-sqlite-ai.md section 14.');
  });

  it('allows start with AUTH_REQUIRED=false', () => {
    expect(() => assertCanStart(loadConfig({ AUTH_REQUIRED: 'false' }))).not.toThrow();
  });
});
