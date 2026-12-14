import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { openSecret, sealSecret, type SealedSecret } from './crypto.ts';
import { ANTHROPIC_BASE_URL, type ProviderSettings } from './providers.ts';

/** llm_config (plan 4.3): one row, id = 1. Plan 5.4 and 7. */
export const LLM_PROVIDERS = ['anthropic', 'openai_compatible'] as const;
export type LlmProvider = (typeof LLM_PROVIDERS)[number];

const MAX_BASE_URL_LENGTH = 300;
const MAX_MODEL_LENGTH = 100;
const MAX_API_KEY_LENGTH = 500;
/** GUESS: keys shorter than this would show in full as the "last 4" value. Refused. */
const MIN_API_KEY_LENGTH = 8;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export const KEY_UNREADABLE_MESSAGE = 'Your saved AI key cannot be read. The secret changed. Enter the key again.';

/** What GET /api/llm/config and PUT answer. Never holds the key. */
export interface LlmConfigView {
  configured: boolean;
  provider: LlmProvider | null;
  base_url: string | null;
  model: string | null;
  key_last4: string | null;
  /** False when no key is saved, or when the saved key cannot be opened with the current APP_SECRET. */
  usable: boolean;
  /** Only when a saved key cannot be opened. */
  error?: { code: 'key_unreadable'; message: string };
}

const NOT_CONFIGURED: LlmConfigView = {
  configured: false,
  provider: null,
  base_url: null,
  model: null,
  key_last4: null,
  usable: false,
};

/** A bad input. The message is plain text and never holds the input value. */
export class LlmInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmInputError';
  }
}

/** The saved key exists but cannot be opened. Usually APP_SECRET changed. Fixed text, no key bytes. */
export class KeyUnreadableError extends Error {
  constructor() {
    super(KEY_UNREADABLE_MESSAGE);
    this.name = 'KeyUnreadableError';
  }
}

const PutSchema = z.object({
  provider: z.enum(LLM_PROVIDERS),
  base_url: z.string().optional(),
  model: z.string(),
  api_key: z.string(),
});

interface LlmRow {
  provider: LlmProvider;
  base_url: string;
  model: string;
  key_last4: string;
  key_iv: Buffer;
  key_tag: Buffer;
  key_ciphertext: Buffer;
}

function readRow(db: DatabaseSync): LlmRow | null {
  const row = db
    .prepare(
      'SELECT provider, base_url, model, key_last4, key_iv, key_tag, key_ciphertext FROM llm_config WHERE id = 1',
    )
    .get() as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    provider: row.provider as LlmProvider,
    base_url: String(row.base_url),
    model: String(row.model),
    key_last4: String(row.key_last4),
    key_iv: Buffer.from(row.key_iv as Uint8Array),
    key_tag: Buffer.from(row.key_tag as Uint8Array),
    key_ciphertext: Buffer.from(row.key_ciphertext as Uint8Array),
  };
}

function sealedOf(row: LlmRow): SealedSecret {
  return { iv: row.key_iv, tag: row.key_tag, ciphertext: row.key_ciphertext };
}

/** Opens the saved key. Throws KeyUnreadableError when the KEK does not match. */
function openRowKey(row: LlmRow, kek: Buffer): string {
  try {
    return openSecret(sealedOf(row), kek);
  } catch {
    throw new KeyUnreadableError();
  }
}

/**
 * Checks a base URL (plan 5.4): https://, or http:// only for localhost, 127.0.0.1 and [::1].
 * No user name, password, query or fragment. Returns the URL without a trailing slash.
 * An empty value means the default, which only Anthropic has.
 */
export function parseBaseUrl(provider: LlmProvider, raw: string): string {
  const text = raw.trim();
  if (text === '') {
    if (provider === 'anthropic') return ANTHROPIC_BASE_URL;
    throw new LlmInputError('Base URL is needed for an OpenAI-compatible provider.');
  }
  if (text.length > MAX_BASE_URL_LENGTH || /\s/.test(text)) {
    throw new LlmInputError('Base URL is not valid.');
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new LlmInputError('Base URL is not valid.');
  }
  const localHttp = url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' && !localHttp) {
    throw new LlmInputError('Base URL must start with https://, or http:// for localhost only.');
  }
  if (url.username !== '' || url.password !== '') {
    throw new LlmInputError('Base URL must not contain a user name or password.');
  }
  if (text.includes('?') || text.includes('#')) {
    throw new LlmInputError('Base URL must not contain a query or # part.');
  }
  return url.href.replace(/\/+$/, '');
}

/** True when the text holds a control character (code 0-31 or 127). */
function hasControlChar(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function parseModel(raw: string): string {
  const model = raw.trim();
  if (model.length < 1 || model.length > MAX_MODEL_LENGTH || hasControlChar(model)) {
    throw new LlmInputError('Model name needs 1 to 100 characters, with no line breaks.');
  }
  return model;
}

/** Returns the trimmed key, or '' when the caller sent an empty key (keep the stored one). */
function parseApiKey(raw: string): string {
  const key = raw.trim();
  if (key === '') return '';
  if (key.length > MAX_API_KEY_LENGTH) {
    throw new LlmInputError('API key is too long.');
  }
  if (/\s/.test(key) || hasControlChar(key)) {
    throw new LlmInputError('API key must not contain spaces or line breaks.');
  }
  if (key.length < MIN_API_KEY_LENGTH) {
    throw new LlmInputError('API key is too short.');
  }
  return key;
}

/** Reports whether the saved key opens with this KEK. Never returns the key. */
function canOpen(row: LlmRow, kek: Buffer): boolean {
  try {
    openRowKey(row, kek);
    return true;
  } catch (err) {
    if (err instanceof KeyUnreadableError) return false;
    throw err;
  }
}

export function getLlmConfig(db: DatabaseSync, kek: Buffer): LlmConfigView {
  const row = readRow(db);
  if (!row) return NOT_CONFIGURED;
  const usable = canOpen(row, kek);
  return {
    configured: true,
    provider: row.provider,
    base_url: row.base_url,
    model: row.model,
    key_last4: row.key_last4,
    usable,
    ...(usable ? {} : { error: { code: 'key_unreadable' as const, message: KEY_UNREADABLE_MESSAGE } }),
  };
}

/**
 * Saves provider, base URL and model. An empty api_key keeps the stored key.
 * An empty api_key may only keep the key when provider and base URL are unchanged.
 * The key is sealed with the KEK before it is written. Throws LlmInputError on bad input.
 */
export function putLlmConfig(db: DatabaseSync, kek: Buffer, input: unknown, now: Date): LlmConfigView {
  const parsed = PutSchema.safeParse(input);
  if (!parsed.success) {
    throw new LlmInputError('Body needs provider, base_url, model and api_key as text.');
  }
  const provider = parsed.data.provider;
  const baseUrl = parseBaseUrl(provider, parsed.data.base_url ?? '');
  const model = parseModel(parsed.data.model);
  const newKey = parseApiKey(parsed.data.api_key);

  const existing = readRow(db);
  let sealed: SealedSecret;
  let last4: string;
  if (newKey !== '') {
    sealed = sealSecret(newKey, kek);
    last4 = newKey.slice(-4);
  } else if (existing) {
    // The stored key would be sent to whatever address is saved, so a change of either one needs the key again.
    if (existing.provider !== provider || existing.base_url !== baseUrl) {
      throw new LlmInputError('Enter the key again when you change the provider or address.');
    }
    sealed = sealedOf(existing);
    last4 = existing.key_last4;
  } else {
    throw new LlmInputError('Enter an API key. No key is saved yet.');
  }

  db.prepare(
    `INSERT INTO llm_config (id, provider, base_url, model, key_last4, key_iv, key_tag, key_ciphertext, updated_at)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       provider = excluded.provider,
       base_url = excluded.base_url,
       model = excluded.model,
       key_last4 = excluded.key_last4,
       key_iv = excluded.key_iv,
       key_tag = excluded.key_tag,
       key_ciphertext = excluded.key_ciphertext,
       updated_at = excluded.updated_at`,
  ).run(provider, baseUrl, model, last4, sealed.iv, sealed.tag, sealed.ciphertext, now.toISOString());

  return getLlmConfig(db, kek);
}

/** Deletes the row, and with it the key. */
export function deleteLlmConfig(db: DatabaseSync): { configured: false } {
  db.prepare('DELETE FROM llm_config WHERE id = 1').run();
  return { configured: false };
}

/**
 * Decrypts the stored key for one provider call. Null when no key is saved.
 * Throws KeyUnreadableError when the key cannot be opened. Never send the result to a client.
 */
export function getProviderSettings(db: DatabaseSync, kek: Buffer): ProviderSettings | null {
  const row = readRow(db);
  if (!row) return null;
  return { provider: row.provider, baseUrl: row.base_url, model: row.model, apiKey: openRowKey(row, kek) };
}
