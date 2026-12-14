// Decides what an upload really is. Checks the extension AND the bytes. Never trusts the name alone.
import type { FileKind } from './types.ts';

export type Sniffed =
  | { ok: true; kind: FileKind; text: string | null }
  | { ok: false; reason: string };

const ALLOWED: Record<string, FileKind> = { csv: 'csv', ofx: 'ofx', qfx: 'qfx', pdf: 'pdf' };

/**
 * A label for the file, safe to store and show. Only the last name part is kept, control
 * characters are dropped, and the length is capped. It is never used as a path.
 */
export function sanitizeLabel(name: string): string {
  const last = name.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const clean = last.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return clean.slice(0, 120) || 'upload';
}

/** Decodes text: UTF-8 first, Windows-1252 for old bank exports. Null when it is not text. */
function decodeText(bytes: Uint8Array): string | null {
  const head = bytes.subarray(0, 8192);
  if (head.includes(0)) return null;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    text = new TextDecoder('windows-1252').decode(bytes);
  }
  const sample = text.slice(0, 4096);
  let control = 0;
  for (let i = 0; i < sample.length; i++) {
    const code = sample.charCodeAt(i);
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) control++;
  }
  if (sample.length > 0 && control / sample.length > 0.02) return null;
  return text;
}

export function sniffFile(label: string, bytes: Uint8Array): Sniffed {
  const ext = (label.includes('.') ? label.split('.').pop() ?? '' : '').toLowerCase();
  const kind = ALLOWED[ext];
  if (!kind) return { ok: false, reason: 'Only .csv, .ofx, .qfx and .pdf files are accepted.' };

  if (kind === 'pdf') {
    const magic = new TextDecoder('ascii').decode(bytes.subarray(0, 5));
    return magic === '%PDF-' ? { ok: true, kind, text: null } : { ok: false, reason: 'File is not a valid PDF.' };
  }

  const text = decodeText(bytes);
  if (text === null) return { ok: false, reason: 'File looks like binary data, not text.' };
  if ((kind === 'ofx' || kind === 'qfx') && !/<OFX>/i.test(text)) {
    return { ok: false, reason: 'File is not an OFX statement.' };
  }
  return { ok: true, kind, text };
}
