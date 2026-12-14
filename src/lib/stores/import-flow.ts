// Import wizard state and steps (plan 8.2, 5.5). Plain TypeScript, no Svelte runes, so tests run it directly.
// The Svelte store (import.svelte.ts) only mirrors this object into $state.
import type {
  ApproveBody,
  BatchInfo,
  CategorizeHandlers,
  CategorizeProgress,
  CommitBody,
  CommitResult,
  CreateBatchResponse,
  ImportRow,
  RowPatch,
  RowsPage,
  RowsQuery,
  ServerState,
  UploadFileSummary,
} from '$lib/api/import-client';
import { ApiError, NetworkError } from '$lib/storage/api';
import { checkFiles } from '$lib/components/import/files';
import { COPY } from '$lib/components/import/copy';
import { countRows, isReady, pendingCount, readyIds, type ReviewCounts, type ReviewFilter } from '$lib/components/import/review';
import { plainServerMessage } from '$lib/components/import/warnings';

export type Stage = 'idle' | 'uploading' | 'parsed' | 'categorizing' | 'review' | 'committing' | 'done' | 'error';

/** Where each stage may go. `error` can go back to the stage that failed (the user retries). */
export const TRANSITIONS: Record<Stage, readonly Stage[]> = {
  idle: ['uploading', 'parsed', 'review', 'idle', 'error'],
  uploading: ['parsed', 'idle', 'error'],
  parsed: ['categorizing', 'idle', 'error'],
  categorizing: ['review', 'parsed', 'idle', 'error'],
  review: ['committing', 'categorizing', 'idle', 'error'],
  committing: ['done', 'review', 'error'],
  done: ['idle'],
  error: ['idle', 'parsed', 'review', 'uploading', 'categorizing', 'committing'],
};

/** sessionStorage key: the batch id of this tab's import, so a page reload can continue it. */
export const SESSION_KEY = 'ynbb.import.batch';
export const ROWS_PAGE = 200;

export interface NewAccountInput {
  name: string;
  type: string;
}

/** The server calls the page uses. Injected so tests can fake them. */
export interface ImportApi {
  createBatch(files: File[], defaultAccountId: string | null): Promise<CreateBatchResponse>;
  getBatch(id: string): Promise<BatchInfo>;
  setBatchAccount(id: string, accountId: string): Promise<{ id: string; default_account_id: string }>;
  categorize(id: string, handlers: CategorizeHandlers): Promise<void>;
  getRows(id: string, query: RowsQuery): Promise<RowsPage>;
  patchRow(rowId: string, patch: RowPatch): Promise<ImportRow>;
  approve(id: string, body: ApproveBody): Promise<{ approved: number }>;
  commit(id: string, body: CommitBody): Promise<CommitResult>;
  deleteBatch(id: string): Promise<{ cancelled: true }>;
  getServerState(): Promise<ServerState>;
}

export interface FlowDeps {
  api: ImportApi;
  /** Pull + push. Resolves with an outcome: 'synced', 'offline' or 'sample'. */
  syncNow: () => Promise<{ outcome: string }>;
  /** Reloads every in-memory store that shows transactions, accounts, categories or rules. */
  reloadStores: () => Promise<void>;
  /** Creates an account on this device and syncs it, so the server knows its id. Resolves with the id. */
  createAccount: (input: NewAccountInput) => Promise<string>;
  /** Where the batch id is kept between page loads. Null = keep nothing (tests). */
  session: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
}

export interface Resumable {
  batchId: string;
  rowCount: number;
}

export interface FlowState {
  stage: Stage;
  /** Plain message for the current problem. Null when there is none. */
  error: string | null;
  /** Plain message for a problem with one row, shown inline. */
  rowError: string | null;
  /** Set when the server refused the commit, or rows still need a look. */
  commitError: string | null;
  files: File[];
  fileError: string | null;
  defaultAccountId: string | null;
  newAccount: NewAccountInput | null;
  aiOn: boolean;
  batchId: string | null;
  results: UploadFileSummary[];
  batchStatus: BatchInfo['status'] | null;
  rowCount: number;
  duplicateCount: number;
  /** AI input tokens read so far, and the per-batch cap. Cap 0 = not known yet. */
  aiUsed: number;
  aiCap: number;
  aiCapReached: boolean;
  /** Plain note after sorting, e.g. the AI limit was reached. */
  sortNotice: string | null;
  progress: CategorizeProgress | null;
  rows: ImportRow[];
  rowsLoading: boolean;
  filter: ReviewFilter;
  shown: number;
  confirmOpen: boolean;
  resumable: Resumable | null;
  result: CommitResult | null;
  /** Rows skipped in this review, counted before the commit. */
  skippedCount: number;
  accountsMade: number;
  syncNotice: string | null;
  busy: boolean;
}

export function initialState(aiOn = false): FlowState {
  return {
    stage: 'idle',
    error: null,
    rowError: null,
    commitError: null,
    files: [],
    fileError: null,
    defaultAccountId: null,
    newAccount: null,
    aiOn,
    batchId: null,
    results: [],
    batchStatus: null,
    rowCount: 0,
    duplicateCount: 0,
    aiUsed: 0,
    aiCap: 0,
    aiCapReached: false,
    sortNotice: null,
    progress: null,
    rows: [],
    rowsLoading: false,
    filter: 'needs',
    shown: ROWS_PAGE,
    confirmOpen: false,
    resumable: null,
    result: null,
    skippedCount: 0,
    accountsMade: 0,
    syncNotice: null,
    busy: false,
  };
}

/** Raised when a step asks for a stage move that TRANSITIONS does not allow. A bug, not a user error. */
export class StageError extends Error {
  constructor(from: Stage, to: Stage) {
    super(`Import cannot go from ${from} to ${to}.`);
    this.name = 'StageError';
  }
}

/** Plain message for any thrown value. Raw server text is shown only when the server wrote it for people. */
export function friendlyError(err: unknown): string {
  if (err instanceof NetworkError) return COPY.serverDown;
  if (err instanceof ApiError) {
    if (err.code === 'http_error' || err.code === 'bad_response') return COPY.genericError;
    return plainServerMessage(err.message);
  }
  if (err instanceof Error && err.message) return err.message;
  return COPY.genericError;
}

function isAbort(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

/**
 * Push queued changes first (for example an account the user just added), then create the batch.
 * The server only accepts an account it already has. If the flush fails (offline, or a server
 * error), go on anyway: the create call shows its own plain message.
 */
export async function createBatchAfterFlush<T>(
  flush: () => Promise<unknown>,
  create: () => Promise<T>
): Promise<T> {
  try {
    await flush();
  } catch {
    // Not fatal here. create() reports the problem.
  }
  return create();
}

export class ImportFlow {
  state: FlowState;
  private listeners = new Set<(s: FlowState) => void>();
  private retryAction: (() => Promise<void>) | null = null;
  private abort: AbortController | null = null;

  constructor(private readonly deps: FlowDeps) {
    this.state = initialState();
  }

  subscribe(fn: (s: FlowState) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private set(patch: Partial<FlowState>): void {
    this.state = { ...this.state, ...patch };
    this.notify();
  }

  private notify(): void {
    for (const fn of this.listeners) fn(this.state);
  }

  /** Moves to a stage, but only along TRANSITIONS. */
  goTo(to: Stage): void {
    const from = this.state.stage;
    if (from !== to && !TRANSITIONS[from].includes(to)) throw new StageError(from, to);
    this.set({ stage: to });
  }

  private fail(message: string, retry: (() => Promise<void>) | null): void {
    this.retryAction = retry;
    this.set({ stage: 'error', error: message, busy: false });
  }

  /** Runs the action that failed last. Only set for failures the user can retry. */
  async retry(): Promise<void> {
    const action = this.retryAction;
    if (!action) return;
    this.retryAction = null;
    this.set({ error: null });
    await action();
  }

  /** Closes the error message and goes back to the last good stage. */
  dismissError(): void {
    const s = this.state;
    const back: Stage = s.batchId ? (s.batchStatus === 'ready' ? 'review' : 'parsed') : 'idle';
    this.retryAction = null;
    this.set({ error: null, stage: back });
  }

  /** Back to the start with a clean page. Keeps only the AI on/off flag. */
  private reset(): void {
    this.deps.session?.removeItem(SESSION_KEY);
    this.retryAction = null;
    this.abort = null;
    this.state = initialState(this.state.aiOn);
    this.notify();
  }

  // ---- Start and resume ------------------------------------------------------------------

  /** Reads AI on/off from the server (llm.configured && llm.usable). A failed read means AI off. */
  async refreshAi(): Promise<void> {
    try {
      const s = await this.deps.api.getServerState();
      this.set({ aiOn: s.llm.configured && s.llm.usable });
    } catch {
      this.set({ aiOn: false });
    }
  }

  /** On page load: if this tab saved a batch id, offer to continue it. Done or cancelled batches are forgotten. */
  async checkResume(): Promise<void> {
    const saved = this.deps.session?.getItem(SESSION_KEY) ?? null;
    if (!saved) return;
    try {
      const batch = await this.deps.api.getBatch(saved);
      if (batch.status === 'committed' || batch.status === 'cancelled') {
        this.deps.session?.removeItem(SESSION_KEY);
        return;
      }
      this.set({ resumable: { batchId: saved, rowCount: batch.row_count } });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) this.deps.session?.removeItem(SESSION_KEY);
      else this.set({ error: friendlyError(err) });
    }
  }

  /** Continue a saved batch. A sorted batch goes to review; any other goes to the sort step. */
  async continueResume(): Promise<void> {
    const r = this.state.resumable;
    if (!r) return;
    this.set({ busy: true, error: null });
    try {
      const batch = await this.deps.api.getBatch(r.batchId);
      this.set({
        resumable: null,
        batchId: r.batchId,
        batchStatus: batch.status,
        // The account chosen for this import, so Continue does not drop it.
        defaultAccountId: batch.default_account_id ?? null,
        rowCount: batch.row_count,
        duplicateCount: batch.duplicate_count,
        aiUsed: batch.ai.input_tokens,
        aiCap: batch.ai.cap_tokens,
        aiCapReached: batch.ai.cap_reached,
      });
      if (batch.status === 'ready') {
        await this.loadRows();
      } else {
        this.set({ busy: false });
        this.goTo('parsed');
      }
    } catch (err) {
      this.fail(friendlyError(err), () => this.continueResume());
    }
  }

  /** Start over: deletes the saved batch on the server, then resets the page. A 404 means it is already gone. */
  async startOver(): Promise<void> {
    const id = this.state.batchId ?? this.state.resumable?.batchId ?? null;
    if (id) {
      this.set({ busy: true, error: null });
      try {
        await this.deps.api.deleteBatch(id);
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 404)) {
          this.fail(friendlyError(err), () => this.startOver());
          return;
        }
      }
    }
    this.reset();
  }

  // ---- Step 1: add files and read them ---------------------------------------------------

  addFiles(picked: File[]): void {
    const merged = [...this.state.files];
    for (const f of picked) {
      if (!merged.some((m) => m.name === f.name && m.size === f.size)) merged.push(f);
    }
    const problem = checkFiles(merged);
    if (problem) {
      this.set({ fileError: problem });
      return;
    }
    this.set({ files: merged, fileError: null });
  }

  removeFile(index: number): void {
    this.set({ files: this.state.files.filter((_, i) => i !== index), fileError: null });
  }

  setDefaultAccount(id: string | null): void {
    this.set({ defaultAccountId: id, newAccount: null });
  }

  /** Step 1 mini form: creates the household account now (pushed to the server), then selects it. Returns true when done. */
  async createAccountNow(input: NewAccountInput): Promise<boolean> {
    const name = input.name.trim();
    if (!name) {
      this.set({ fileError: COPY.accountNameNeeded });
      return false;
    }
    this.set({ busy: true, fileError: null });
    try {
      const id = await this.deps.createAccount({ name, type: input.type });
      this.set({ busy: false, defaultAccountId: id, newAccount: null, accountsMade: this.state.accountsMade + 1 });
      return true;
    } catch (err) {
      this.set({ busy: false, fileError: friendlyError(err) });
      return false;
    }
  }

  /**
   * A restored batch whose account is gone: the user picks the one account for the whole batch.
   * The server moves every row to it. Before a batch exists, this only sets the choice.
   */
  async chooseBatchAccount(accountId: string): Promise<void> {
    const batchId = this.state.batchId;
    if (!batchId) {
      this.setDefaultAccount(accountId);
      return;
    }
    this.set({ busy: true, error: null });
    try {
      await this.deps.api.setBatchAccount(batchId, accountId);
      this.set({ busy: false, defaultAccountId: accountId });
    } catch (err) {
      this.set({ busy: false, error: friendlyError(err) });
    }
  }

  /** "Create a new account" with a name and type. The name is checked when reading starts. */
  setNewAccount(input: NewAccountInput | null): void {
    this.set({ newAccount: input, defaultAccountId: input ? null : this.state.defaultAccountId });
  }

  /** Step 1 to step 2: creates the chosen new account, then uploads the files. */
  async readStatements(): Promise<void> {
    const problem = checkFiles(this.state.files);
    if (problem) {
      this.set({ fileError: problem });
      return;
    }
    const newAccount = this.state.newAccount;
    if (newAccount && !newAccount.name.trim()) {
      this.set({ fileError: COPY.accountNameNeeded });
      return;
    }
    this.set({ busy: true, error: null, fileError: null, commitError: null });
    this.goTo('uploading');
    try {
      let accountId = this.state.defaultAccountId;
      let accountsMade = this.state.accountsMade;
      if (newAccount) {
        accountId = await this.deps.createAccount({ name: newAccount.name.trim(), type: newAccount.type });
        accountsMade += 1;
      }
      const res = await this.deps.api.createBatch(this.state.files, accountId);
      this.deps.session?.setItem(SESSION_KEY, res.id);
      this.set({
        batchId: res.id,
        batchStatus: 'parsed',
        results: res.files,
        rowCount: res.files.reduce((n, f) => n + f.rows, 0),
        duplicateCount: res.files.reduce((n, f) => n + f.duplicates, 0),
        defaultAccountId: accountId,
        accountsMade,
        busy: false,
      });
      this.goTo('parsed');
    } catch (err) {
      this.fail(friendlyError(err), () => this.readStatements());
    }
  }

  // ---- Step 3: sort ----------------------------------------------------------------------

  /** Step 2 to step 3: rules, then AI. Ends in review, or in an error that can be retried. */
  async sort(): Promise<void> {
    const batchId = this.state.batchId;
    if (!batchId) return;
    const controller = new AbortController();
    this.abort = controller;
    this.set({ busy: true, error: null, sortNotice: null, progress: null });
    this.goTo('categorizing');
    const outcome: { done: boolean; streamError: { code: string; message: string } | null } = {
      done: false,
      streamError: null,
    };
    try {
      const batch = await this.deps.api.getBatch(batchId);
      this.set({ aiUsed: batch.ai.input_tokens, aiCap: batch.ai.cap_tokens, aiCapReached: batch.ai.cap_reached });

      await this.deps.api.categorize(batchId, {
        signal: controller.signal,
        onProgress: (p) => this.set({ progress: p }),
        onDone: (d) => {
          outcome.done = true;
          // The final total, so the "AI used" line is right after the sort ends.
          this.set({
            batchStatus: 'ready',
            sortNotice: d.cap_reached ? COPY.aiCapReached : null,
            aiUsed: d.tokens_used ?? this.state.aiUsed,
          });
        },
        onError: (e) => {
          outcome.streamError = e;
        },
      });

      if (outcome.streamError) {
        // The server put the batch back to parsed. Rules were kept.
        this.set({ batchStatus: 'parsed', progress: null });
        this.fail(outcome.streamError.message || COPY.genericError, () => this.sort());
        return;
      }
      if (!outcome.done) {
        this.set({ batchStatus: 'parsed', progress: null });
        this.fail(COPY.genericError, () => this.sort());
        return;
      }
      this.set({ progress: null });
      await this.loadRows();
    } catch (err) {
      if (isAbort(err)) return; // cancelSort() has already taken over
      this.set({ progress: null });
      this.fail(friendlyError(err), () => this.sort());
    } finally {
      if (this.abort === controller) this.abort = null;
    }
  }

  /** Cancel in step 3: stops the stream and deletes the batch. A 409 means the server is still busy: show it with a retry. */
  async cancelSort(): Promise<void> {
    this.abort?.abort();
    const id = this.state.batchId;
    this.set({ progress: null, busy: true });
    if (id) {
      try {
        await this.deps.api.deleteBatch(id);
      } catch (err) {
        const busy = err instanceof ApiError && err.status === 409;
        this.set({ busy: false, stage: 'parsed' });
        this.fail(busy ? COPY.sortStillBusy : friendlyError(err), () => this.cancelSort());
        return;
      }
    }
    this.reset();
  }

  // ---- Step 4: review --------------------------------------------------------------------

  /** Loads every row of the batch, 200 per request, so counts and filters are complete. */
  async loadRows(): Promise<void> {
    const batchId = this.state.batchId;
    if (!batchId) return;
    this.set({ rowsLoading: true });
    try {
      const rows: ImportRow[] = [];
      let total = 0;
      do {
        const page = await this.deps.api.getRows(batchId, { limit: ROWS_PAGE, offset: rows.length });
        total = page.total;
        rows.push(...page.rows);
        if (page.rows.length === 0) break;
      } while (rows.length < total);
      this.set({ rows, rowsLoading: false, busy: false, stage: 'review', shown: ROWS_PAGE });
    } catch (err) {
      this.set({ rowsLoading: false });
      this.fail(friendlyError(err), () => this.loadRows());
    }
  }

  setFilter(filter: ReviewFilter): void {
    this.set({ filter, shown: ROWS_PAGE, commitError: null });
  }

  showMore(): void {
    this.set({ shown: this.state.shown + ROWS_PAGE });
  }

  counts(): ReviewCounts {
    return countRows(this.state.rows);
  }

  /** Approve every ready row in one call. Returns the number the server approved. */
  async approveReady(): Promise<number> {
    const batchId = this.state.batchId;
    const ids = readyIds(this.state.rows);
    if (!batchId || ids.length === 0) return 0;
    this.set({ busy: true, rowError: null });
    try {
      const res = await this.deps.api.approve(batchId, { row_ids: ids });
      const approving = new Set(ids);
      this.set({
        busy: false,
        rows: this.state.rows.map((r) => (approving.has(r.id) ? { ...r, status: 'approved' } : r)),
      });
      return res.approved;
    } catch (err) {
      this.set({ busy: false, rowError: friendlyError(err) });
      return 0;
    }
  }

  /** Saves one change to a row. Returns false, with an inline message, when it fails. */
  async patchRow(rowId: string, patch: RowPatch): Promise<boolean> {
    this.set({ rowError: null });
    try {
      const updated = await this.deps.api.patchRow(rowId, patch);
      this.set({ rows: this.state.rows.map((r) => (r.id === rowId ? updated : r)) });
      return true;
    } catch (err) {
      this.set({ rowError: friendlyError(err) || COPY.rowSaveFailed });
      return false;
    }
  }

  // ---- Step 5: confirm and commit --------------------------------------------------------

  /**
   * Opens the confirm step. When it cannot open, it says why in plain words, next to the button.
   * Rows that need a look: filters to them. Sorted rows not approved yet: says to approve them. Nothing approved: says so.
   */
  openConfirm(): boolean {
    const rows = this.state.rows;
    const needLook = rows.filter((r) => !r.is_duplicate && r.status === 'pending' && !isReady(r)).length;
    if (needLook > 0) {
      this.set({ commitError: COPY.stillNeedLook(needLook), filter: 'needs', shown: ROWS_PAGE, confirmOpen: false });
      return false;
    }
    const readyPending = rows.filter((r) => !r.is_duplicate && r.status === 'pending' && isReady(r)).length;
    if (readyPending > 0) {
      this.set({ commitError: COPY.approveReadyFirst(readyPending), confirmOpen: false });
      return false;
    }
    if (countRows(rows).approved === 0) {
      this.set({ commitError: COPY.approveFirst, confirmOpen: false });
      return false;
    }
    this.set({ confirmOpen: true, commitError: null });
    return true;
  }

  /** "Remember this" on a changed row. Its own PATCH, so the choice is kept even if the category was saved earlier. */
  async setRemember(rowId: string, remember: boolean): Promise<boolean> {
    return this.patchRow(rowId, { remember });
  }

  closeConfirm(): void {
    this.set({ confirmOpen: false });
  }

  /**
   * Commit the approved rows. The server refuses (409) while rows still need a look.
   * On success: forget the batch id, sync, reload stores, show Done.
   */
  async commit(): Promise<void> {
    const batchId = this.state.batchId;
    if (!batchId) return;
    const skipped = this.counts().skipped;
    this.set({ busy: true, commitError: null, rowError: null, confirmOpen: false, skippedCount: skipped });
    this.goTo('committing');
    let result: CommitResult;
    try {
      result = await this.deps.api.commit(batchId, {});
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        await this.backToReviewAfterRefusal(err.message);
        return;
      }
      this.fail(friendlyError(err), () => this.commit());
      return;
    }

    this.deps.session?.removeItem(SESSION_KEY);
    this.set({ result, batchStatus: 'committed' });
    try {
      const sync = await this.deps.syncNow();
      if (sync.outcome !== 'synced') this.set({ syncNotice: COPY.doneSyncPending });
    } catch {
      this.set({ syncNotice: COPY.doneSyncPending });
    }
    try {
      await this.deps.reloadStores();
    } catch {
      this.set({ syncNotice: COPY.doneSyncPending });
    }
    this.set({ busy: false, stage: 'done' });
  }

  /**
   * The server refused the commit. If rows still need a look, reload them, filter to those and say how many.
   * Otherwise show the server's own plain message (for example: an approved row has no account).
   */
  private async backToReviewAfterRefusal(serverMessage: string): Promise<void> {
    this.set({ busy: true, stage: 'review' });
    await this.loadRows();
    if (this.state.stage !== 'review') return; // loadRows showed an error
    const pending = pendingCount(this.state.rows);
    this.set({
      commitError: pending > 0 ? COPY.stillNeedLook(pending) : serverMessage || COPY.commitBlocked,
      filter: pending > 0 ? 'needs' : this.state.filter,
      shown: ROWS_PAGE,
    });
  }

  /** Step 6: "Import more". Back to the start. */
  importMore(): void {
    this.reset();
  }

  /** True while leaving would lose the user's place. Drives the page-leave warning. */
  get hasUnfinishedWork(): boolean {
    const s = this.state;
    return s.batchId !== null && s.stage !== 'done' && s.stage !== 'idle';
  }
}
