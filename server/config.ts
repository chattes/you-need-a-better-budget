import { APP_SECRET_MIN_LENGTH } from './llm/crypto.ts';
import { parseAllowedHosts } from './middleware/local-guard.ts';

export interface ServerConfig {
  host: string;
  port: number;
  dataDir: string;
  authRequired: boolean;
  /** True when HOST is not a loopback address, so other machines can reach the server. */
  exposedToNetwork: boolean;
  /** APP_SECRET, when set. Seeds the key-encryption key for the AI key (plan 7). */
  appSecret?: string;
  /** Extra host names the Host header may use, from ALLOWED_HOSTS. Port ignored. */
  allowedHosts: string[];
}

export const LOGIN_NOT_BUILT_MESSAGE = 'Login is not built yet. See docs/plan-sqlite-ai.md section 14.';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export function loadConfig(env: Record<string, string | undefined> = process.env): ServerConfig {
  const host = env.HOST?.trim() || '127.0.0.1';

  const portText = env.PORT?.trim() || '8787';
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be a whole number from 1 to 65535.');
  }

  const dataDir = env.DATA_DIR?.trim() || './data';

  const authText = (env.AUTH_REQUIRED ?? 'false').trim().toLowerCase();
  if (authText !== 'true' && authText !== 'false') {
    throw new Error('AUTH_REQUIRED must be true or false.');
  }

  // An empty value (as Docker Compose passes it when unset) means not set.
  // Set but weak is an error, not a silent fallback. The value is never echoed.
  const appSecret = env.APP_SECRET === undefined || env.APP_SECRET === '' ? undefined : env.APP_SECRET;
  if (appSecret !== undefined && appSecret.length < APP_SECRET_MIN_LENGTH) {
    throw new Error(`APP_SECRET must be at least ${APP_SECRET_MIN_LENGTH} characters.`);
  }
  if (appSecret !== undefined && new Set(appSecret).size === 1) {
    throw new Error('APP_SECRET must not be one repeated character. Use a long random text.');
  }

  return {
    host,
    port,
    dataDir,
    authRequired: authText === 'true',
    exposedToNetwork: !LOOPBACK_HOSTS.has(host),
    appSecret,
    allowedHosts: parseAllowedHosts(env.ALLOWED_HOSTS),
  };
}

/** Throws when the config asks for something this build cannot do yet. */
export function assertCanStart(config: ServerConfig): void {
  if (config.authRequired) {
    throw new Error(LOGIN_NOT_BUILT_MESSAGE);
  }
}
