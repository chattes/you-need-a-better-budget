// Typed client for the statement import API (plan 5.5, 5.8). Shapes mirror server/import/routes.ts.
// Every function takes an optional fetcher, so tests can fake the network.
import { apiJson, type Fetcher } from '$lib/storage/api';
import { streamSse } from './sse';

export type ImportFileKind = 'csv' | 'ofx' | 'qfx' | 'pdf';

export interface AccountGuess {
  accountId: string | null;
  name: string | null;
  last4: string | null;
  matchedBy: 'name' | 'last4' | 'default' | null;
}

export interface UploadFileSummary {
  name: string;
  /** Null when the file was rejected before parsing. */
  kind: ImportFileKind | null;
  rows: number;
  duplicates: number;
  skipped: boolean;
  account_guess: AccountGuess;
  period: { start: string; end: string } | null;
  /** Plain English sentences from the server. There are no codes. */
  warnings: string[];
}

export interface CreateBatchResponse {
  id: string;
  status: 'parsed';
  files: UploadFileSummary[];
  ai: { input_tokens: number; output_tokens: number };
}

/** Batch status. `ready` = sorted and waiting for review. */
export type BatchStatus = 'parsed' | 'categorizing' | 'ready' | 'committed' | 'cancelled';

export interface BatchInfo {
  id: string;
  status: BatchStatus;
  /** The one account for the whole batch. Null only for uploads that named none (API use). */
  default_account_id: string | null;
  row_count: number;
  duplicate_count: number;
  ai: { input_tokens: number; output_tokens: number; cap_tokens: number; cap_reached: boolean };
}

export type RowType = 'expense' | 'income' | 'reimbursement' | 'refund' | 'transfer';
export type RowStatus = 'pending' | 'approved' | 'skipped';
export type DecidedBy = 'rule' | 'ai' | 'user' | 'none';

/** What the server proposes for a row. Extra keys are kept but not used by the UI. */
export interface ImportProposal {
  type: string;
  category_id: string | null;
  tags: string[];
  flags: string[];
  confidence: number;
  rule_id?: string;
  transfer_row_id?: string;
  remember?: boolean;
  [key: string]: unknown;
}

export interface ImportRow {
  id: string;
  source_file: string;
  row_no: number;
  date: string;
  amount_cents: number;
  description_raw: string;
  payee_clean: string;
  /** Readable payee name for display (title case). payee_clean is the lowercase matching text. */
  payee_name: string;
  is_duplicate: boolean;
  decided_by: DecidedBy | string;
  proposal: ImportProposal;
  status: RowStatus | string;
  account_id: string | null;
}

export interface RowsPage {
  rows: ImportRow[];
  total: number;
}

export interface RowPatch {
  status?: RowStatus;
  payee_clean?: string;
  category_id?: string | null;
  type?: RowType;
  tags?: string[];
  remember?: boolean;
}

export type ApproveBody = { all_pending: true } | { row_ids: string[] };

export interface CategorizeDone {
  ready: number;
  needs_review: number;
  ai: { input_tokens: number; output_tokens: number } | boolean;
  cap_reached: boolean;
  /** Input tokens used by this batch in total (the number the per-batch cap is checked against). */
  tokens_used?: number;
}

export interface CategorizeProgress {
  stage: 'rules' | 'ai';
  done: number;
  total: number;
  tokens_used: number;
}

export interface CategorizeHandlers {
  onProgress?: (p: CategorizeProgress) => void;
  onDone?: (d: CategorizeDone) => void;
  /** Error sent inside the stream (after the 200 answer). */
  onError?: (e: { code: string; message: string }) => void;
  signal?: AbortSignal;
  fetcher?: Fetcher;
}

export interface CommitResult {
  committed: number;
  created: { accounts: number; categories: number; groups: number; rules: number };
  transactions: string[];
}

export interface ServerState {
  auth_required: boolean;
  llm: { configured: boolean; provider: string | null; model: string | null; key_last4: string | null; usable: boolean };
  sample_active: boolean;
}

/** Optional new-item list for commit. The web app sends {} today: accounts are created and synced before upload. */
export interface CommitBody {
  create_missing?: {
    accounts?: Array<{ id?: string; name: string; type: string }>;
    categories?: Array<{ id?: string; name: string; group?: string; type?: 'expense' | 'income' }>;
  };
}

export function createBatch(files: File[], defaultAccountId: string | null, fetcher?: Fetcher): Promise<CreateBatchResponse> {
  const form = new FormData();
  for (const file of files) form.append('files', file);
  if (defaultAccountId) form.append('default_account_id', defaultAccountId);
  return apiJson<CreateBatchResponse>('/import/batches', { method: 'POST', body: form }, fetcher);
}

export function getBatch(id: string, fetcher?: Fetcher): Promise<BatchInfo> {
  return apiJson<BatchInfo>(`/import/batches/${encodeURIComponent(id)}`, {}, fetcher);
}

/** Sets the one account for the whole batch (every row moves to it). Used after a restore when the old account is gone. */
export function setBatchAccount(
  id: string,
  accountId: string,
  fetcher?: Fetcher,
): Promise<{ id: string; default_account_id: string }> {
  return apiJson<{ id: string; default_account_id: string }>(
    `/import/batches/${encodeURIComponent(id)}`,
    { method: 'PATCH', body: JSON.stringify({ default_account_id: accountId }) },
    fetcher,
  );
}

/** Runs rules, then AI. Calls handlers as events arrive. Resolves when the stream ends. */
export async function categorize(id: string, handlers: CategorizeHandlers = {}): Promise<void> {
  const stream = streamSse(`/import/batches/${encodeURIComponent(id)}/categorize`, {
    method: 'POST',
    body: {},
    signal: handlers.signal,
    fetcher: handlers.fetcher,
  });
  for await (const ev of stream) {
    const data = parseData(ev.data);
    if (ev.event === 'progress') handlers.onProgress?.(data as CategorizeProgress);
    else if (ev.event === 'batch_done') handlers.onDone?.(data as CategorizeDone);
    else if (ev.event === 'error') handlers.onError?.(data as { code: string; message: string });
  }
}

export interface RowsQuery {
  status?: RowStatus;
  duplicates?: 'hide' | 'show';
  limit?: number;
  offset?: number;
}

export function getRows(batchId: string, query: RowsQuery = {}, fetcher?: Fetcher): Promise<RowsPage> {
  const params = new URLSearchParams();
  if (query.status) params.set('status', query.status);
  if (query.duplicates) params.set('duplicates', query.duplicates);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.offset !== undefined) params.set('offset', String(query.offset));
  const qs = params.toString();
  return apiJson<RowsPage>(`/import/batches/${encodeURIComponent(batchId)}/rows${qs ? `?${qs}` : ''}`, {}, fetcher);
}

export function patchRow(rowId: string, patch: RowPatch, fetcher?: Fetcher): Promise<ImportRow> {
  return apiJson<ImportRow>(
    `/import/rows/${encodeURIComponent(rowId)}`,
    { method: 'PATCH', body: JSON.stringify(patch) },
    fetcher,
  );
}

export function approve(batchId: string, body: ApproveBody, fetcher?: Fetcher): Promise<{ approved: number }> {
  return apiJson<{ approved: number }>(
    `/import/batches/${encodeURIComponent(batchId)}/approve`,
    { method: 'POST', body: JSON.stringify(body) },
    fetcher,
  );
}

export function commit(batchId: string, body: CommitBody = {}, fetcher?: Fetcher): Promise<CommitResult> {
  return apiJson<CommitResult>(
    `/import/batches/${encodeURIComponent(batchId)}/commit`,
    { method: 'POST', body: JSON.stringify(body) },
    fetcher,
  );
}

export function deleteBatch(batchId: string, fetcher?: Fetcher): Promise<{ cancelled: true }> {
  return apiJson<{ cancelled: true }>(`/import/batches/${encodeURIComponent(batchId)}`, { method: 'DELETE' }, fetcher);
}

/** GET /api/state. Used to know if AI is on (llm.configured && llm.usable). */
export function getServerState(fetcher?: Fetcher): Promise<ServerState> {
  return apiJson<ServerState>('/state', {}, fetcher);
}

function parseData(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return {};
  }
}
