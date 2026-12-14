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
import { PDF_MAX_PAGES, PDF_PROMPT_SYSTEM, extractPdfPages, parsePdfText } from './parse-pdf.ts';
import type { ChatProvider } from '../llm/providers.ts';
import type { AccountHint, FileKind, ParseResult, ParsedRow, Period } from './types.ts';

/** Hard caps on rows (VERIFY_c1 item 12). Over the cap the upload is refused with 413 invalid_input. */
export const MAX_ROWS_PER_FILE = 50_000;
export const MAX_ROWS_PER_BATCH = 100_000;
export const TOO_MANY_ROWS_MESSAGE = 'Too many rows. Split the file.';

export interface RowLimits {
  maxRowsPerFile: number;
  maxRowsPerBatch: number;
}

export const DEFAULT_ROW_LIMITS: RowLimits = { maxRowsPerFile: MAX_ROWS_PER_FILE, maxRowsPerBatch: MAX_ROWS_PER_BATCH };

/** Thrown when a file or the batch has more rows than allowed. Nothing is written. */
export class TooManyRowsError extends Error {
  constructor() {
    super(TOO_MANY_ROWS_MESSAGE);
    this.name = 'TooManyRowsError';
  }
}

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
  /** Every account the file holds (OFX can hold several), with the account each one matched. */
  accounts_found: Array<{ last4: string | null; account_id: string | null }>;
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
  /** Row caps. Defaults to the production limits. Tests lower them. */
  limits?: RowLimits;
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
  const result: ParseResult = { rows: [], warnings: [], dropped: {}, account: null, accounts: [], period: null };
  if (!deps.provider) {
    result.warnings.push('PDF needs an AI key. Add one in Settings to read PDF statements.');
    return result;
  }
  let text;
  try {
    text = await extractPdfPages(file.bytes);
  } catch {
    result.warnings.push('The PDF could not be opened.');
    return result;
  }
  if (text.totalPages > PDF_MAX_PAGES) {
    result.warnings.push(`pdf_too_long: The PDF has ${text.totalPages} pages. Only the first ${PDF_MAX_PAGES} were read.`);
  }
  if (text.textSkipped > 0) {
    result.warnings.push(`pdf_truncated: ${text.textSkipped} pages were not read. The extracted text is over 1 MB.`);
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
    parsed = await parsePdfText(text.pages, ask);
  } catch (err) {
    const code = err instanceof Error && 'code' in err ? String((err as { code: unknown }).code) : 'provider_error';
    result.warnings.push(`The AI could not read this PDF (${code === 'provider_timeout' ? 'timeout' : 'provider error'}).`);
    return result;
  }
  parsed.warnings.unshift(...result.warnings);
  if (capNotice) parsed.warnings.push('AI limit reached: part of this PDF was not read.');
  return parsed;
}

interface Staged {
  row: ParsedRow;
  file: string;
  fileIdx: number;
  accountId: string | null;
  guess: AccountGuess;
  /** Every key that makes this row a duplicate when known (account forms x base and FITID). */
  keys: string[];
  /** Stored as the transaction import_id at commit. Computed once, here, from the values as parsed. */
  dedupeKey: string;
  legacyId: string;
  fitid: string | null;
  occurrence: number;
  payee: string;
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
  const limits = deps.limits ?? DEFAULT_ROW_LIMITS;
  const accounts: AccountRef[] = loadAccounts(db);
  const budget = { input: 0, output: 0 };
  const id = randomUUID();
  // One account for the whole batch (the browser always sends one). When it is a real account, every row of
  // every file goes to it. File-name and OFX ACCTID guesses are then information only (account_guess, accounts_found).
  const batchAccountId = defaultAccountId !== null && accounts.some((a) => a.id === defaultAccountId) ? defaultAccountId : null;

  const summaries: FileSummary[] = [];
  const staged: Staged[] = [];

  for (const file of files) {
    if (file.rejectReason) {
      summaries.push({
        name: file.label,
        kind: null,
        rows: 0,
        duplicates: 0,
        skipped: true,
        account_guess: { accountId: null, name: null, last4: null, matchedBy: null },
        accounts_found: [],
        period: null,
        warnings: [file.rejectReason],
        account_id: null,
      });
      continue;
    }

    // Occurrence counts are per file (plan 8.3): the first identical row of a file keeps the base key,
    // the second gets occurrence 2, and so on. The same file again in the batch then matches as a duplicate.
    const occurrences = new Map<string, number>();
    const nextOccurrence = (text: string): number => {
      const n = (occurrences.get(text) ?? 0) + 1;
      occurrences.set(text, n);
      return n;
    };

    const parsed = await parseFile(file, deps, budget);
    if (parsed.rows.length > limits.maxRowsPerFile) throw new TooManyRowsError();
    const warnings = [...parsed.warnings];
    const fileGuess = guessAccount(parsed.account, accounts, defaultAccountId);
    const hints: AccountHint[] = parsed.accounts.length > 0 ? parsed.accounts : parsed.account ? [parsed.account] : [];
    const accountsFound = hints.map((hint) => {
      const g = guessAccount(hint, accounts, defaultAccountId);
      return { last4: g.last4, account_id: g.accountId };
    });
    const fileStart = staged.length;
    const fileIdx = summaries.length;

    for (const row of parsed.rows) {
      const guessed = row.accountHint ? guessAccount(row.accountHint, accounts, defaultAccountId) : fileGuess;
      const rowGuess: AccountGuess =
        batchAccountId === null ? guessed : { ...guessed, accountId: batchAccountId, matchedBy: 'default' };
      const payee = normalisePayee(row.description);
      const primaryAccount = accountKeyOf(rowGuess.accountId, rowGuess);
      // A row matched to an account can still be a row first seen while its account was unknown (a new
      // account created at commit). Its key from that time is checked too, so the re-import still matches.
      const accountForms = [primaryAccount];
      if (rowGuess.accountId !== null && (rowGuess.name || rowGuess.last4)) accountForms.push(accountKeyOf(null, rowGuess));
      // Legacy: rows imported before the batch account existed were stored under the account the file guessed.
      // That key is checked too, so they still dedupe. Only this guessed account counts; other accounts never do.
      if (batchAccountId !== null && guessed.accountId !== null && guessed.accountId !== batchAccountId) {
        accountForms.push(accountKeyOf(guessed.accountId, guessed));
      }

      const keys: string[] = [];
      let dedupeKey = '';
      let occurrence = 1;
      accountForms.forEach((form, index) => {
        const base = baseKey(row.date, row.amountCents, payee, form);
        const baseNo = nextOccurrence(base);
        const baseOcc = occurrenceKey(base, baseNo);
        keys.push(baseOcc);
        let fitidOcc: string | null = null;
        if (row.fitid) {
          const fid = fitidKey(form, row.fitid, row.date, row.amountCents);
          fitidOcc = occurrenceKey(fid, nextOccurrence(fid));
          keys.push(fitidOcc);
        }
        // The first form (the account as matched now) gives the stored key and the occurrence number.
        if (index === 0) {
          dedupeKey = fitidOcc ?? baseOcc;
          occurrence = baseNo;
        }
      });

      staged.push({
        row,
        file: file.label,
        fileIdx,
        accountId: rowGuess.accountId,
        guess: rowGuess,
        keys,
        dedupeKey,
        // The old browser import stored the account NAME, so the legacy key uses the matched account's name.
        legacyId: legacyKey(
          row.date,
          row.amountCents,
          row.description,
          accounts.find((a) => a.id === rowGuess.accountId)?.name ?? rowGuess.name ?? '',
        ),
        fitid: row.fitid,
        occurrence,
        payee,
      });
      if (staged.length > limits.maxRowsPerBatch) throw new TooManyRowsError();
    }
    const mine = staged.slice(fileStart);
    summaries.push({
      name: file.label,
      kind: file.kind,
      rows: mine.length,
      duplicates: 0,
      skipped: mine.length === 0,
      account_guess: fileGuess,
      accounts_found: accountsFound,
      period: parsed.period,
      warnings,
      account_id: batchAccountId ?? fileGuess.accountId,
    });
  }

  // Duplicates: in file order, against the database and earlier rows of this batch.
  const existing = loadExisting(db);
  const dupes = markDuplicates(
    staged.map((s): KeyedRow => ({ keys: s.keys, legacyId: s.legacyId, date: s.row.date, amountCents: s.row.amountCents })),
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
      JSON.stringify(summaries.map(({ name, kind, rows, duplicates, skipped, account_guess, accounts_found, period, warnings, account_id }) => ({
        name, kind, rows, duplicates, skipped, account_guess, accounts_found, period, warnings, account_id,
      }))),
      stamp,
      stamp,
    );
    const insert = db.prepare(
      `INSERT INTO import_rows (id, batch_id, source_file, row_no, date, amount_cents, description_raw, payee_clean, fitid, dedupe_key, is_duplicate, decided_by, proposal_json, status, account_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'none', ?, 'pending', ?)`,
    );
    staged.forEach((s, i) => {
      const proposal: Record<string, unknown> = { occurrence: s.occurrence, account_name: s.guess.name, legacy_key: s.legacyId };
      if (s.row.needsReview) proposal.needs_review = true;
      if (s.row.needsReview) proposal.warnings = ['pdf_total_sign_mismatch: The rows add up to the statement total with the opposite sign. Check this row.'];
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
        s.dedupeKey,
        dupes[i] ? 1 : 0,
        JSON.stringify(proposal),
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
