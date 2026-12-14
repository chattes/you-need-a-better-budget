// CSV statements: the app's own export format (shared/csv.ts) and common bank layouts.
import Papa from 'papaparse';
import { parseCsv } from '../../shared/csv.ts';
import { parseAmountToCents } from '../../shared/money-parse.ts';
import {
  countDrop,
  emptyResult,
  periodOf,
  withDropNote,
  toIsoDate,
  type AccountHint,
  type ParseResult,
  type ParsedRow,
} from './types.ts';

export interface CsvOptions {
  /** true = flip signs, false = keep, undefined = detect (card hint + mostly positive). */
  invert?: boolean;
  /** Filename, used only for the card hint. */
  label?: string;
}

const HEADER_DATE = ['date', 'posted', 'posted date', 'transaction date', 'trans date', 'date posted', 'posting date'];
const HEADER_DESC = ['description', 'payee', 'memo', 'name', 'details', 'merchant', 'transaction description'];
const HEADER_AMOUNT = ['amount', 'transaction amount'];
const HEADER_DEBIT = ['debit', 'withdrawal', 'withdrawals', 'money out', 'debit amount'];
const HEADER_CREDIT = ['credit', 'deposit', 'deposits', 'money in', 'credit amount'];
const HEADER_ACCOUNT = ['account', 'account name'];
const HEADER_LAST4 = ['account number', 'card number', 'account last 4', 'last 4', 'last four', 'account last four'];
const CARD_HINT = /visa|master ?card|amex|american express|credit card|card statement|discover/i;

/** Column positions by role. -1 when the file has no such column. */
interface Columns {
  date: number;
  desc: number[];
  amount: number;
  debit: number;
  credit: number;
  account: number;
  last4: number;
}

function norm(h: string): string {
  return h.trim().toLowerCase().replace(/\s+/g, ' ');
}

function findHeaderRow(table: string[][]): number {
  for (let i = 0; i < Math.min(table.length, 25); i++) {
    const names = (table[i] ?? []).map(norm);
    const hasDate = names.some((n) => HEADER_DATE.includes(n));
    const hasAmount = names.some((n) => HEADER_AMOUNT.includes(n) || HEADER_DEBIT.includes(n) || HEADER_CREDIT.includes(n));
    if (hasDate && hasAmount) return i;
  }
  return -1;
}

function columnsOf(names: string[]): Columns {
  const pick = (list: string[]) => names.findIndex((n) => list.includes(n));
  const desc: number[] = [];
  names.forEach((n, i) => {
    if (HEADER_DESC.includes(n)) desc.push(i);
  });
  return {
    date: pick(HEADER_DATE),
    desc,
    amount: pick(HEADER_AMOUNT),
    debit: pick(HEADER_DEBIT),
    credit: pick(HEADER_CREDIT),
    account: pick(HEADER_ACCOUNT),
    last4: pick(HEADER_LAST4),
  };
}

type DateOrder = 'MDY' | 'DMY';

/** Slash, dot or dash date with day and month in the first two parts. Anchored, so ISO dates do not match. */
const AMBIGUOUS_DATE = /^\d{1,2}[-/.]\d{1,2}[-/.](\d{2}|\d{4})$/;

/** Reads a slash date with the given order. Returns YYYY-MM-DD or null. */
function parseDate(text: string, order: DateOrder): string | null {
  const t = text.trim();
  const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(t);
  if (iso) return toIsoDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const slash = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/.exec(t);
  if (!slash) return null;
  const a = Number(slash[1]);
  const b = Number(slash[2]);
  const year = slash[3]!.length === 2 ? 2000 + Number(slash[3]) : Number(slash[3]);
  return order === 'MDY' ? toIsoDate(year, a, b) : toIsoDate(year, b, a);
}

/** Works out MM/DD or DD/MM from the file. Any day above 12 settles it. */
function detectDateOrder(cells: string[]): { order: DateOrder; guessed: boolean; mixed: boolean } {
  let firstBig = false;
  let secondBig = false;
  for (const cell of cells) {
    const m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/.exec(cell.trim());
    if (!m) continue;
    if (Number(m[1]) > 12) firstBig = true;
    if (Number(m[2]) > 12) secondBig = true;
  }
  if (firstBig && secondBig) return { order: 'MDY', guessed: false, mixed: true };
  if (firstBig) return { order: 'DMY', guessed: false, mixed: false };
  if (secondBig) return { order: 'MDY', guessed: false, mixed: false };
  return { order: 'MDY', guessed: true, mixed: false };
}

/** Parses the app's own export (shared/csv.ts). Returns null when the header is not that format. */
function parseAppFormat(text: string, result: ParseResult): boolean {
  const head = text.slice(0, 2000).split(/\r?\n/)[0] ?? '';
  const names = head.split(',').map((h) => h.replace(/^"|"$/g, '').trim());
  const looksLikeApp = ['Date', 'Amount', 'Description', 'Account', 'Type'].every((h) => names.includes(h));
  if (!looksLikeApp) return false;
  const parsed = parseCsv(text);
  for (const row of parsed.rows) {
    result.rows.push({
      date: row.date,
      amountCents: row.amount,
      description: row.description,
      fitid: null,
      accountHint: row.account ? { name: row.account } : null,
    });
  }
  if (parsed.errors.length > 0) countDrop(result, 'unreadable', parsed.errors.length);
  return true;
}

/** Parses a bank CSV. Header row found automatically. Never throws on bad rows: they are counted. */
export function parseCsvStatement(text: string, options: CsvOptions = {}): ParseResult {
  return withDropNote(parseCsvInner(text, options));
}

function parseCsvInner(text: string, options: CsvOptions): ParseResult {
  const result = emptyResult();
  if (text.trim() === '') {
    result.warnings.push('The file is empty.');
    return result;
  }
  if (parseAppFormat(text, result)) {
    result.period = periodOf(result.rows);
    result.account = accountFromRows(result.rows);
    return result;
  }

  const table = Papa.parse<string[]>(text, { header: false, skipEmptyLines: 'greedy' }).data;
  const headerAt = findHeaderRow(table);
  if (headerAt < 0) {
    result.warnings.push('No header row with a date and an amount was found. Bank CSVs need one.');
    return result;
  }
  if (headerAt > 0) result.warnings.push(`${headerAt} line(s) above the header row were ignored.`);

  const names = (table[headerAt] ?? []).map(norm);
  const cols = columnsOf(names);
  const body = table.slice(headerAt + 1);

  const preHeader = table.slice(0, headerAt).map((r) => r.join(' ')).join(' ');
  const hintText = `${options.label ?? ''} ${preHeader} ${names.join(' ')}`;
  const cardHint = CARD_HINT.test(hintText);

  const dateCells = body.map((r) => (cols.date >= 0 ? (r[cols.date] ?? '') : ''));
  const { order, guessed, mixed } = detectDateOrder(dateCells);
  // Only day-month forms with a slash, dot or dash can be ambiguous. ISO dates (2026-03-04) never are.
  if (guessed && dateCells.some((c) => AMBIGUOUS_DATE.test(c.trim()))) {
    result.warnings.push('Slash dates were read as MM/DD/YYYY (a guess: no day above 12 was found). Check the dates.');
  }
  if (mixed) result.warnings.push('Dates use both day-first and month-first forms. Rows that do not fit MM/DD/YYYY were dropped.');

  const built: ParsedRow[] = [];
  const hints: AccountHint[] = [];
  for (const cells of body) {
    const cell = (i: number) => (i >= 0 ? (cells[i] ?? '').trim() : '');
    const date = cols.date >= 0 ? parseDate(cell(cols.date), order) : null;
    if (!date) {
      countDrop(result, 'no_date');
      continue;
    }

    let amount: number | null = null;
    if (cols.amount >= 0) {
      amount = parseAmountToCents(cell(cols.amount));
    } else {
      const debit = cell(cols.debit) ? parseAmountToCents(cell(cols.debit)) : null;
      const credit = cell(cols.credit) ? parseAmountToCents(cell(cols.credit)) : null;
      if (debit !== null || credit !== null) amount = (credit ?? 0) - Math.abs(debit ?? 0);
    }
    if (amount === null) {
      countDrop(result, 'no_amount');
      continue;
    }

    const description = cols.desc
      .map((i) => cell(i))
      .filter((v, i, all) => v !== '' && all.indexOf(v) === i)
      .join(' ');
    const hint: AccountHint | null = accountHintOf(cell(cols.account), cell(cols.last4));
    if (hint) hints.push(hint);
    built.push({ date, amountCents: amount, description, fitid: null, accountHint: hint });
  }

  // Sign: a card statement can list purchases as positive. Flip only with a card hint and mostly positive amounts.
  const positive = built.filter((r) => r.amountCents > 0).length;
  const mostlyPositive = built.length > 0 && positive / built.length >= 0.8;
  const invert = options.invert ?? (cardHint && mostlyPositive);
  if (invert) {
    for (const r of built) r.amountCents = -r.amountCents;
    result.warnings.push('Card file: amounts were flipped so purchases are negative. Check the signs.');
  } else if (built.length > 0 && positive === built.length) {
    result.warnings.push('All amounts are positive. Expenses should be negative. Check the signs.');
  }

  result.rows = built;
  result.period = periodOf(built);
  result.account = hints[0] ?? null;
  return result;
}

function accountHintOf(name: string, last4Text: string): AccountHint | null {
  const hint: AccountHint = {};
  if (name) hint.name = name;
  const digits = last4Text.replace(/\D/g, '');
  if (digits.length >= 4) hint.last4 = digits.slice(-4);
  return hint.name || hint.last4 ? hint : null;
}

function accountFromRows(rows: ParsedRow[]): AccountHint | null {
  return rows.find((r) => r.accountHint)?.accountHint ?? null;
}
