// Helpers for the import tests. Synthetic data only. No network: the AI is a scripted mock.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { upsertRow, type EntityName } from '../db/entities.ts';
import { createMockProvider, type ChatRequest, type ProviderEvent } from '../llm/providers.ts';
import type { UploadFile } from '../import/pipeline.ts';
import { sniffFile, sanitizeLabel } from '../import/sniff.ts';

const FIXTURES = fileURLToPath(new URL('../../src/test/fixtures/import/', import.meta.url));

export function fixtureBytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(`${FIXTURES}${name}`));
}

/** An UploadFile built the same way the route builds it (sniff, then label). */
export function uploadOf(name: string, label = name): UploadFile {
  const bytes = fixtureBytes(name);
  const sniffed = sniffFile(sanitizeLabel(label), bytes);
  if (!sniffed.ok) return { label, kind: 'csv', bytes, text: null, rejectReason: sniffed.reason };
  return { label: sanitizeLabel(label), kind: sniffed.kind, bytes, text: sniffed.text };
}

export function textUpload(label: string, text: string): UploadFile {
  const bytes = new TextEncoder().encode(text);
  const sniffed = sniffFile(sanitizeLabel(label), bytes);
  if (!sniffed.ok) return { label, kind: 'csv', bytes, text: null, rejectReason: sniffed.reason };
  return { label: sanitizeLabel(label), kind: sniffed.kind, bytes, text: sniffed.text };
}

const STAMP = '2026-01-01T00:00:00.000Z';

/** Writes one live entity row through the same upsert path as sync. */
export function seed(db: DatabaseSync, entity: EntityName, id: string, data: Record<string, unknown>, updatedAt = STAMP): void {
  const full = { ...data, id, updated_at: updatedAt, deleted_at: null };
  upsertRow(db, entity, { id, data: JSON.stringify(full), updated_at: updatedAt, deleted_at: null });
}

export function seedAccount(db: DatabaseSync, id: string, name: string, balance = 0): void {
  seed(db, 'accounts', id, {
    name,
    type: 'chequing',
    balance,
    currency: 'CAD',
    is_budget_account: true,
    is_closed: false,
    sort_order: 0,
    created_at: STAMP,
    device_id: 'test',
  });
}

export function seedGroup(db: DatabaseSync, id: string, name: string): void {
  seed(db, 'groups', id, { name, icon: 'Folder', color: '#000', sort_order: 0, is_collapsed: false, budget: null, created_at: STAMP, device_id: 'test' });
}

export function seedCategory(db: DatabaseSync, id: string, name: string, groupId: string | null = null): void {
  seed(db, 'categories', id, {
    name,
    group_id: groupId,
    icon: 'Tag',
    color: '#000',
    monthly_target: null,
    target_percent: null,
    cadence: 'monthly',
    due_day: null,
    rollover_mode: 'rolls_over',
    duration: 'ongoing',
    duration_month: null,
    note: '',
    goal_id: null,
    is_archived: false,
    sort_order: 0,
    created_at: STAMP,
    device_id: 'test',
  });
}

export function seedRule(db: DatabaseSync, id: string, pattern: string, categoryId: string, source = 'user'): void {
  seed(db, 'rules', id, { merchant_pattern: pattern, category_id: categoryId, source, match_count: 0, last_matched_at: null, created_at: STAMP, device_id: 'test' });
}

export function seedTag(db: DatabaseSync, id: string, name: string): void {
  seed(db, 'tags', id, { name, color: '#000', created_at: STAMP, device_id: 'test' });
}

/** Scripted AI. Answers categorise calls from the row list, and PDF calls with fixed rows. */
export interface AiLog {
  calls: number;
  categorizeCalls: number;
  requests: ChatRequest[];
}

export function mockAi(options: {
  categories: Array<{ id: string; name: string }>;
  /** Replies for categorise calls, in order. Each is raw text. When empty, the default reply is used. */
  replies?: string[];
  /** Override: decide the reply for one categorise call. */
  decide?: (payload: { rows: Array<{ i: number; payee_clean: string; amount: number }> }) => unknown;
  /** Reply for PDF extraction calls. */
  pdfReply?: string;
  inputTokens?: number;
  outputTokens?: number;
}): { provider: ReturnType<typeof createMockProvider>; log: AiLog } {
  const log: AiLog = { calls: 0, categorizeCalls: 0, requests: [] };
  const inTok = options.inputTokens ?? 500;
  const outTok = options.outputTokens ?? 50;
  const provider = createMockProvider((req) => {
    log.calls++;
    log.requests.push(req);
    let text: string;
    if (req.system.startsWith('You categorise')) {
      log.categorizeCalls++;
      const scripted = options.replies?.shift();
      if (scripted !== undefined) text = scripted;
      else {
        const payload = JSON.parse(req.messages[0]!.content) as { rows: Array<{ i: number; payee_clean: string; amount: number }> };
        if (options.decide) {
          text = JSON.stringify(options.decide(payload));
        } else {
          const grocery = options.categories.find((c) => c.name === 'Groceries')?.id ?? null;
          text = JSON.stringify(
            payload.rows.map((r) => ({
              i: r.i,
              type: r.amount < 0 ? 'expense' : 'income',
              category_id: /grocery/i.test(r.payee_clean) ? grocery : null,
              flags: [],
              confidence: 0.9,
            })),
          );
        }
      }
    } else {
      text = options.pdfReply ?? '{"rows":[],"statement_total_cents":null}';
    }
    const events: ProviderEvent[] = [
      { type: 'text_delta', text },
      { type: 'done', inputTokens: inTok, outputTokens: outTok, estimated: false },
    ];
    return events;
  });
  return { provider, log };
}

export interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

/** Parses an SSE body into events, in order. */
export function parseSse(text: string): SseEvent[] {
  return text
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const event = /^event: (.*)$/m.exec(block)?.[1] ?? 'message';
      const data = /^data: (.*)$/m.exec(block)?.[1] ?? '{}';
      return { event, data: JSON.parse(data) as Record<string, unknown> };
    });
}

export const TEST_KEY = 'sk-test-0000000000000000-not-real';

/** A PDF with one page per entry. Each page is a list of text lines. Same layout as makePdf. */
export function makePdfPages(pages: string[][]): Uint8Array {
  const esc = (t: string) => t.replace(/[()\\]/g, (m) => `\\${m}`);
  const n = pages.length;
  // Object numbers: 1 catalog, 2 pages, then per page (page, content) pairs, then the font.
  const pageIds = pages.map((_, i) => 3 + i * 2);
  const fontId = 3 + n * 2;
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${n} >>`,
  ];
  pages.forEach((lines, i) => {
    const body = lines.map((l) => `(${esc(l)}) Tj T*`).join(' ');
    const content = `BT /F1 12 Tf 14 TL 50 750 Td ${body} ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${pageIds[i]! + 1} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`,
    );
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

/** A minimal valid PDF (ASCII, computed xref). Lines become text-layer lines. No lines = no text. */
export function makePdf(lines: string[]): Uint8Array {
  const esc = (t: string) => t.replace(/[()\\]/g, (m) => `\\${m}`);
  const body = lines.map((l) => `(${esc(l)}) Tj T*`).join(' ');
  const content = `BT /F1 12 Tf 14 TL 50 750 Td ${body} ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}
