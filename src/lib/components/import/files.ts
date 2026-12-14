// Client-side checks for the files the user picks. Same limits as the server (server/import/routes.ts).
import { COPY } from './copy';

export const MAX_FILES = 20;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 25 * 1024 * 1024;

const ALLOWED = ['csv', 'ofx', 'qfx', 'pdf'] as const;

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot === -1 ? '' : name.slice(dot + 1).toLowerCase();
}

export function isAllowedName(name: string): boolean {
  return (ALLOWED as readonly string[]).includes(extensionOf(name));
}

export interface FileLike {
  name: string;
  size: number;
}

/** Returns one plain message, or null when the list is fine. Checks the new list as a whole. */
export function checkFiles(files: readonly FileLike[]): string | null {
  if (files.length === 0) return COPY.noFiles;
  if (files.length > MAX_FILES) return COPY.tooManyFiles;
  for (const f of files) {
    if (!isAllowedName(f.name)) return COPY.fileTypeWrong;
    if (f.size > MAX_FILE_BYTES) return COPY.fileTooBig;
  }
  const total = files.reduce((sum, f) => sum + f.size, 0);
  if (total > MAX_TOTAL_BYTES) return COPY.totalTooBig;
  return null;
}

/** Shows bytes as KB or MB with one decimal place, for the file list. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** True when the file is a PDF (needs AI to read). */
export function isPdf(name: string): boolean {
  return extensionOf(name) === 'pdf';
}
