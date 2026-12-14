import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Plan section 7: AES-256-GCM, 12-byte IV, 16-byte tag, fixed additional data. */
const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEK_BYTES = 32;
const KEK_SALT = 'ynbb-kek-v1';
const AAD = Buffer.from('ynbb-llm-key', 'utf8');
export const APP_SECRET_MIN_LENGTH = 32;
export const KEY_FILE_NAME = 'app.key';

export interface SealedSecret {
  iv: Buffer;
  tag: Buffer;
  ciphertext: Buffer;
}

/** Encrypts one secret with a fresh random IV. Same text sealed twice gives different bytes. */
export function sealSecret(plain: string, kek: Buffer): SealedSecret {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, kek, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(AAD);
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return { iv, tag: cipher.getAuthTag(), ciphertext };
}

/** Decrypts a sealed secret. Throws when the bytes, the tag or the KEK are wrong. */
export function openSecret(sealed: SealedSecret, kek: Buffer): string {
  const decipher = createDecipheriv(ALGORITHM, kek, sealed.iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(AAD);
  decipher.setAuthTag(sealed.tag);
  try {
    return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]).toString('utf8');
  } catch {
    // Plain message only: the bytes and the key must never reach logs or responses.
    throw new Error('The saved AI key cannot be opened.');
  }
}

/** KEK from the APP_SECRET env value (plan 7, option 1). */
export function kekFromAppSecret(appSecret: string): Buffer {
  return scryptSync(appSecret, KEK_SALT, KEK_BYTES);
}

/**
 * KEK from ${DATA_DIR}/app.key (plan 7, option 2). Created on first use with mode 0600.
 * Warns when an existing file is readable by others. The key bytes are never logged.
 */
export function kekFromKeyFile(dataDir: string, warn: (message: string) => void): Buffer {
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, KEY_FILE_NAME);
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
    const mode = statSync(file).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      warn(`Warning: ${file} is readable by other users (mode ${mode.toString(8)}). Set it to 600.`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    bytes = randomBytes(KEK_BYTES);
    writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' });
    chmodSync(file, 0o600);
  }
  if (bytes.length !== KEK_BYTES) {
    throw new Error(`${KEY_FILE_NAME} in the data folder is damaged. Expected 32 bytes.`);
  }
  return bytes;
}

/** Picks the KEK: APP_SECRET when set, otherwise the app.key file in DATA_DIR. */
export function resolveKek(options: {
  appSecret?: string;
  dataDir: string;
  warn: (message: string) => void;
}): Buffer {
  if (options.appSecret !== undefined) {
    return kekFromAppSecret(options.appSecret);
  }
  return kekFromKeyFile(options.dataDir, options.warn);
}
