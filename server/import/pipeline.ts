// Upload pipeline (plan 8.2 stages 1-5): parse, detect, normalise, dedupe, stage rows. No rules, no AI
// categorising. PDFs are the one exception: their rows come from AI (plan 8.5), so they are read here.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { normalisePayee } from '../../shared/payee.ts';
import { askAi, type AiReply } from './ai.ts';
import { addDailyUsed, dailyUsed, dayKey, type ImportCaps } from './caps.ts';
import { accountKeyOf, guessAccount, loadAccounts, overlappingBatches, type AccountGuess, type AccountRef } from './detect.ts';
import { baseKey, fitidKey, legacyKey, loadExisting, markDuplicates, occurrenceKey, type KeyedRow } from './dedupe.ts';
import { parseCsvStatement } from './parse-csv.ts';
import { parseOfxStatement } from './parse-ofx.ts';
import { PDF_PROMPT_SYSTEM, extractPdfPages, parsePdfText } from './parse-pdf.ts';
import type { ChatProvider } from '../llm/providers.ts';
import type { FileKind, ParseResult, ParsedRow, Period } from './types.ts';

export interface UploadFile {
  /** Sanitised label. Stored and shown only. Never a path. */
  label: string;
  kind: FileKind;
  bytes: Uint8Array;
  /** Decoded text for csv/ofx/qfx. Null for pdf. */
  text: string | null;
  /** Set when the sniff check failed. The file is listed as skipped. */
  rejectReason?: string;
}

export interface FileSummary {
  name: string;
  kind: FileKind | null;
  rows: number;
  duplicates: number;
  skipped: boolean;
  account_guess: AccountGuess;
  period: Period | null;
  warnings: string[];
  /** Kept for overlap checks. */
  account_id: string | null;
}

export interface UploadDeps {
  db: DatabaseSync;
  now: Date;
  caps: ImportCaps;
  /** AI provider for PDF rows. Null when no key is saved. */
  provider: ChatProvider | null;
}

export interface UploadResult {
  id: string;
  status: 'parsed';
  files: Omit<FileSummary, 'account_id'>[];
  ai: { input_tokens: number; output_tokens: number };
}

/** Parses one accepted file into rows. PDFs use AI when a provider exists, within the caps. */
async function parseFile(
  file: UploadFile,
  deps: UploadDeps,
  budget: { input: number; output: number },
): Promise<ParseResult> {
  if (file.kind === 'csv') return parseCsvStatement(file.text ?? '', { label: file.label });
  if (file.kind === 'ofx' || file.kind === 'qfx') return parseOfxStatement(file.text ?? '');

  // PDF
  const result: ParseResult = { rows: [], warnings: [], dropped: {}, account: null, period: null };
  if (!deps.provider) {
    result.warnings.push('PDF needs an AI key. Add one in Settings to read PDF statements.');
    return result;
  }
  let pages: string[];
  try {
    pages = await extractPdfPages(file.bytes);
  } catch {
    result.warnings.push('The PDF could not be opened.');
    return result;
  }
  const provider = deps.provider;
  let capNotice = false;
  const ask = async (chunk: string): Promise<string> => {
    const day = dayKey(deps.now);
    const overBatch = budget.input >= deps.caps.maxInputTokens || budget.output >= deps.caps.maxOutputTokens;
    const overDay = dailyUsed(deps.db, day) >= deps.caps.dailyTokenCap;
    if (overBatch || overDay) {
      capNotice = true;
      return '';
    }
    const reply: AiReply = await askAi(provider, PDF_PROMPT_SYSTEM, chunk, Math.min(8000, deps.caps.maxOutputTokens));
    budget.input += reply.inputTokens;
    budget.output += reply.outputTokens;
    addDailyUsed(deps.db, day, reply.inputTokens + reply.outputTokens, deps.now);
    return reply.text;
  };
  let parsed: ParseResult;
  try {
    parsed = await parsePdfText(pages, ask);
  } catch (err) {
    const code = err instanceof Error && 'code' in err ? String((err as { code: unknown }).code) : 'provider_error';
    result.warnings.push(`The AI could not read this PDF (${code === 'provider_timeout' ? 'timeout' : 'provider error'}).`);
    return result;
  }
  if (capNotice) parsed.warnings.push('AI limit reached: part of this PDF was not read.');
  return parsed;
}

/**
 * Parses every file, decides accounts, marks duplicates, and writes one batch with its rows.
 * Nothing goes into the entity tables here. Only the staging tables change.
 */
export async function createBatch(
  deps: UploadDeps,
  files: UploadFile[],
  defaultAccountId: string | null,
): Promise<UploadResult> {
  const { db, now } = deps;
  const accounts: AccountRef[] = loadAccounts(db);
  const existing = loadExisting(db);
  const budget = { input: 0, output: 0 };
  const id = randomUUID();

  const summaries: FileSummary[] = [];
  const staged: Array<{ row: ParsedRow; file: string; fileIdx: number; accountId: string | null; guess: AccountGuess; key: KeyedRow; base: string; fitid: string | null; occurrence: number; payee: string }> = [];

  for (const file of files) {
    if (file.rejectReason) {
      summaries.push({
        name: file.label,
        kind: null,
        rows: 0,
        duplicates: 0,
        skipped: true,
        account_guess: { accountId: null, name: null, last4: null, matchedBy: null },
        period: null,
        warnings: [file.rejectReason],
        account_id: null,
      });
      continue;
    }

    const parsed = await parseFile(file, deps, budget);
    const warnings = [...parsed.warnings];
    const fileGuess = guessAccount(parsed.account, accounts, defaultAccountId);
    const occurrences = new Map<string, number>();
    const fileStart = staged.length;
    const fileIdx = summaries.length;

    for (const row of parsed.rows) {
      const rowGuess = row.accountHint ? guessAccount(row.accountHint, accounts, defaultAccountId) : fileGuess;
      const payee = normalisePayee(row.description);
      const accountKey = accountKeyOf(rowGuess.accountId, rowGuess);
      const base = baseKey(row.date, row.amountCents, payee, accountKey);
      const occurrence = (occurrences.get(base) ?? 0) + 1;
      occurrences.set(base, occurrence);
      const keys = [occurrenceKey(base, occurrence)];
      if (row.fitid) keys.push(fitidKey(accountKey, row.fitid));
      staged.push({
        row,
        file: file.label,
        fileIdx,
        accountId: rowGuess.accountId,
        guess: rowGuess,
        key: {
          keys,
          // The old browser import stored the account NAME, so the legacy key uses the matched account's name.
          legacyId: legacyKey(
            row.date,
            row.amountCents,
            row.description,
            accounts.find((a) => a.id === rowGuess.accountId)?.name ?? rowGuess.name ?? '',
          ),
          date: row.date,
          amountCents: row.amountCents,
        },
        base,
        fitid: row.fitid,
        occurrence,
        payee,
      });
    }
    const mine = staged.slice(fileStart);
    summaries.push({
      name: file.label,
      kind: file.kind,
      rows: mine.length,
      duplicates: 0,
      skipped: mine.length === 0,
      account_guess: fileGuess,
      period: parsed.period,
      warnings,
      account_id: fileGuess.accountId,
    });
  }

  // Duplicates: in file order, against the database and earlier rows of this batch.
  const dupes = markDuplicates(
    staged.map((s) => s.key),
    existing,
  );
  staged.forEach((s, i) => {
    if (dupes[i]) summaries[s.fileIdx]!.duplicates++;
  });

  // Overlap warning: an earlier batch used the same account for an overlapping period.
  for (const summary of summaries) {
    if (summary.account_id && summary.period) {
      const n = overlappingBatches(db, id, summary.account_id, summary.period);
      if (n > 0) summary.warnings.push('This period overlaps an earlier import for the same account. Duplicates are marked.');
    }
  }

  const stamp = now.toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO import_batches (id, status, default_account_id, file_count, row_count, ai_input_tokens, ai_output_tokens, files_json, created_at, updated_at)
       VALUES (?, 'parsed', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      defaultAccountId,
      files.length,
      staged.length,
      budget.input,
      budget.output,
      JSON.stringify(summaries.map(({ name, kind, rows, duplicates, skipped, account_guess, period, warnings, account_id }) => ({
        name, kind, rows, duplicates, skipped, account_guess, period, warnings, account_id,
      }))),
      stamp,
      stamp,
    );
    const insert = db.prepare(
      `INSERT INTO import_rows (id, batch_id, source_file, row_no, date, amount_cents, description_raw, payee_clean, fitid, dedupe_key, is_duplicate, decided_by, proposal_json, status, account_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'none', ?, 'pending', ?)`,
    );
    staged.forEach((s, i) => {
      insert.run(
        randomUUID(),
        id,
        s.file,
        i + 1,
        s.row.date,
        s.row.amountCents,
        s.row.description,
        s.payee,
        s.fitid,
        occurrenceKey(s.base, s.occurrence),
        dupes[i] ? 1 : 0,
        JSON.stringify({ occurrence: s.occurrence, account_name: s.guess.name, legacy_key: s.key.legacyId }),
        s.accountId,
      );
    });
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return {
    id,
    status: 'parsed',
    files: summaries.map(({ account_id: _ignored, ...rest }) => rest),
    ai: { input_tokens: budget.input, output_tokens: budget.output },
  };
}
