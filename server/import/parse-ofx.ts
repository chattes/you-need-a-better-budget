// OFX 1.x (SGML, tags often unclosed) and 2.x (XML). Reads STMTTRN blocks. No dependency.
import { parseAmountToCents } from '../../shared/money-parse.ts';
import {
  countDrop,
  emptyResult,
  periodOf,
  toIsoDate,
  withDropNote,
  type AccountHint,
  type ParseResult,
  type ParsedRow,
} from './types.ts';

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, body: string) => {
    if (body[0] === '#') {
      const code = body[1]?.toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : match;
    }
    return ENTITIES[body.toLowerCase()] ?? match;
  });
}

/**
 * Leaf values inside a block. Works for both forms: SGML `<TAG>value` ends at the next `<` or line end,
 * XML `<TAG>value</TAG>` ends at the next `<`. Returns the first value of each tag.
 */
function leaves(block: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /<([A-Za-z0-9.]+)>([^<\r\n]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(block)) !== null) {
    const tag = m[1]!.toUpperCase();
    if (!out.has(tag)) out.set(tag, decodeEntities(m[2]!.trim()));
  }
  return out;
}

/** OFX date: YYYYMMDD with optional time and zone. Returns YYYY-MM-DD or null. */
export function parseOfxDate(text: string | undefined): string | null {
  if (!text) return null;
  const m = /^(\d{4})(\d{2})(\d{2})/.exec(text.trim());
  if (!m) return null;
  return toIsoDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

/** Text between the first `<tag>` and the matching end (or the next tag of the same name). */
function section(text: string, tag: string): string | null {
  const open = new RegExp(`<${tag}>`, 'i').exec(text);
  if (!open) return null;
  const rest = text.slice(open.index + open[0].length);
  const close = new RegExp(`</${tag}>`, 'i').exec(rest);
  return close ? rest.slice(0, close.index) : rest;
}

export function parseOfxStatement(text: string): ParseResult {
  return withDropNote(parseOfxInner(text));
}

function parseOfxInner(text: string): ParseResult {
  const result = emptyResult();
  if (!/<OFX>/i.test(text)) {
    result.warnings.push('File is not an OFX statement.');
    return result;
  }

  // Account: the first BANKACCTFROM or CCACCTFROM block.
  const acctBlock = section(text, 'BANKACCTFROM') ?? section(text, 'CCACCTFROM') ?? '';
  const acctId = leaves(acctBlock).get('ACCTID') ?? '';
  const last4 = acctId.replace(/\D/g, '').slice(-4);
  const hint: AccountHint | null = acctId ? (last4 ? { acctId, last4 } : { acctId }) : null;
  result.account = hint;

  const list = section(text, 'BANKTRANLIST') ?? section(text, 'CCTRANLIST') ?? text;
  const listHead = leaves(list.split(/<STMTTRN>/i)[0] ?? '');
  const dtStart = parseOfxDate(listHead.get('DTSTART'));
  const dtEnd = parseOfxDate(listHead.get('DTEND'));

  // Each STMTTRN block runs until the next STMTTRN, the matching close, or the end of the list.
  const blocks = list.split(/<STMTTRN>/i).slice(1).map((b) => b.split(/<\/STMTTRN>/i)[0] ?? '');
  const rows: ParsedRow[] = [];
  for (const block of blocks) {
    const v = leaves(block);
    const date = parseOfxDate(v.get('DTPOSTED'));
    if (!date) {
      countDrop(result, 'no_date');
      continue;
    }
    const amount = parseAmountToCents((v.get('TRNAMT') ?? '').replace(/,(?=\d+$)/, '.'));
    if (amount === null) {
      countDrop(result, 'no_amount');
      continue;
    }
    const name = v.get('NAME') ?? '';
    const memo = v.get('MEMO') ?? '';
    const description = name && memo && memo !== name ? `${name} ${memo}` : name || memo;
    const fitid = v.get('FITID') || null;
    rows.push({ date, amountCents: amount, description, fitid, accountHint: hint });
  }

  result.rows = rows;
  result.period = dtStart && dtEnd ? { start: dtStart, end: dtEnd } : periodOf(rows);
  if (rows.length === 0 && blocks.length === 0) result.warnings.push('No transactions (STMTTRN) were found.');
  return result;
}
