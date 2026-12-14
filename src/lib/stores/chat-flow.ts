// Chat logic for the Ask screen, with no Svelte in it, so it can be tested. chat.svelte.ts wraps it.
// Every number and every saved message comes from the server. After each reply the thread is read again,
// so the screen always matches what the server kept (including a "[stopped]" partial answer).
import { ApiError, NetworkError } from '$lib/storage/api';
import type {
  ChatMessageView,
  ChatStreamEvent,
  ChatThreadSummary,
  ChatThreadView
} from '$lib/api/chat-client';
import { COPY, toolLabel } from '$lib/components/chat/copy';

/** Longest question the server takes, in characters. Same number as the server. */
export const MAX_QUESTION_CHARS = 2000;
/** Short pause before reading the thread again after Stop, so the server can save the partial answer. */
const STOP_SETTLE_MS = 300;

export interface ChatApi {
  listThreads(): Promise<{ threads: ChatThreadSummary[] }>;
  createThread(): Promise<{ id: string; title: string }>;
  getThread(id: string): Promise<ChatThreadView>;
  deleteThread(id: string): Promise<unknown>;
  sendMessage(
    threadId: string,
    content: string,
    signal: AbortSignal
  ): AsyncIterable<ChatStreamEvent>;
  getAiConfig(): Promise<{ configured: boolean; usable: boolean }>;
}

export interface ChatState {
  threads: ChatThreadSummary[];
  activeId: string | null;
  messages: ChatMessageView[];
  /** The question being answered right now. Shown before the server saves it. */
  pendingQuestion: string | null;
  /** The answer text so far. */
  pendingText: string;
  /** Plain-words label of the tool that is running, or null. */
  toolLabel: string | null;
  streaming: boolean;
  /** 'missing' shows the "needs an AI key" card. */
  aiState: 'unknown' | 'ready' | 'missing';
  /** Plain message for the screen, or null. */
  error: string | null;
  /** The last question, so the screen can put it back in the box ("Try again"). */
  lastQuestion: string | null;
}

export interface ChatFlowOptions {
  api: ChatApi;
  /** Waits this long (ms). Tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
}

const INITIAL: ChatState = {
  threads: [],
  activeId: null,
  messages: [],
  pendingQuestion: null,
  pendingText: '',
  toolLabel: null,
  streaming: false,
  aiState: 'unknown',
  error: null,
  lastQuestion: null
};

function isAbort(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

/** Plain message for a server refusal. The server text is already plain; codes map to the screen's words. */
function messageFor(err: unknown): string {
  if (err instanceof NetworkError) return COPY.networkError;
  if (err instanceof ApiError) {
    if (err.code === 'cap_reached') return COPY.capReached;
    if (err.code === 'conflict') return err.message;
    if (err.code === 'ai_not_configured') return err.message;
    if (err.code === 'invalid_input') return err.message;
    if (err.message) return err.message;
  }
  return COPY.genericError;
}

export class ChatFlow {
  private current: ChatState = { ...INITIAL };
  private listeners = new Set<(s: ChatState) => void>();
  private controller: AbortController | null = null;
  private stopping = false;
  private readonly api: ChatApi;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: ChatFlowOptions) {
    this.api = options.api;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  get state(): ChatState {
    return this.current;
  }

  subscribe(listener: (s: ChatState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(patch: Partial<ChatState>): void {
    this.current = { ...this.current, ...patch };
    for (const listener of this.listeners) listener(this.current);
  }

  /** Whether the server has an AI key that can be used. */
  async refreshAi(): Promise<void> {
    try {
      const cfg = await this.api.getAiConfig();
      this.set({ aiState: cfg.configured && cfg.usable ? 'ready' : 'missing' });
    } catch {
      // Keep 'unknown'. The screen will ask again on the next send.
    }
  }

  async refreshThreads(): Promise<void> {
    try {
      const { threads } = await this.api.listThreads();
      this.set({ threads });
    } catch (err) {
      this.set({ error: messageFor(err) });
    }
  }

  async openThread(id: string): Promise<void> {
    if (this.current.streaming) return;
    this.set({ activeId: id, messages: [], error: null });
    try {
      const thread = await this.api.getThread(id);
      if (this.current.activeId === id) this.set({ messages: thread.messages });
    } catch (err) {
      this.set({ error: messageFor(err) });
    }
  }

  newChat(): void {
    if (this.current.streaming) return;
    this.set({ activeId: null, messages: [], error: null });
  }

  async removeThread(id: string): Promise<void> {
    if (this.current.streaming && this.current.activeId === id) return;
    try {
      await this.api.deleteThread(id);
    } catch (err) {
      this.set({ error: messageFor(err) });
      return;
    }
    if (this.current.activeId === id) this.set({ activeId: null, messages: [] });
    await this.refreshThreads();
  }

  /** Stops the answer that is running. The server keeps what was written, marked "[stopped]". */
  stop(): void {
    if (!this.controller) return;
    this.stopping = true;
    this.controller.abort();
  }

  /** Sends one question. Creates a chat first when none is open. */
  async send(text: string): Promise<void> {
    const content = text.trim();
    if (content === '') {
      this.set({ error: COPY.emptyQuestion });
      return;
    }
    if (Array.from(content).length > MAX_QUESTION_CHARS) {
      this.set({ error: COPY.tooLong });
      return;
    }
    if (this.current.streaming) {
      this.set({ error: COPY.busy });
      return;
    }

    const controller = new AbortController();
    this.controller = controller;
    this.stopping = false;
    this.set({
      streaming: true,
      pendingQuestion: content,
      pendingText: '',
      toolLabel: null,
      error: null,
      lastQuestion: content
    });

    try {
      let threadId = this.current.activeId;
      if (threadId === null) {
        const created = await this.api.createThread();
        threadId = created.id;
        this.set({ activeId: threadId });
        await this.refreshThreads();
      }
      for await (const event of this.api.sendMessage(threadId, content, controller.signal)) {
        this.apply(event);
      }
    } catch (err) {
      if (!isAbort(err)) {
        if (err instanceof ApiError && err.code === 'ai_not_configured')
          this.set({ aiState: 'missing' });
        this.set({ error: messageFor(err) });
      }
    } finally {
      this.controller = null;
      this.set({ streaming: false, toolLabel: null });
      if (this.stopping) await this.sleep(STOP_SETTLE_MS);
      // The pending question and answer stay on screen until the saved thread is loaded, so nothing flickers.
      await this.reloadActive();
      this.set({ pendingQuestion: null, pendingText: '' });
      await this.refreshThreads();
    }
  }

  /** The question to put back in the box, for "Try again". Clears the error. */
  takeLastQuestion(): string | null {
    const q = this.current.lastQuestion;
    this.set({ error: null });
    return q;
  }

  dismissError(): void {
    this.set({ error: null });
  }

  private apply(event: ChatStreamEvent): void {
    switch (event.type) {
      case 'text_delta':
        this.set({ pendingText: this.current.pendingText + event.text });
        break;
      case 'tool_call':
        this.set({ toolLabel: toolLabel(event.name) });
        break;
      case 'tool_result':
        this.set({ toolLabel: null });
        break;
      case 'error':
        if (event.code === 'ai_not_configured') this.set({ aiState: 'missing' });
        this.set({ error: event.code === 'cap_reached' ? COPY.capReached : event.message });
        break;
      default:
        break;
    }
  }

  private async reloadActive(): Promise<void> {
    const id = this.current.activeId;
    if (id === null) return;
    try {
      const thread = await this.api.getThread(id);
      if (this.current.activeId === id) this.set({ messages: thread.messages });
    } catch {
      // The thread may have been removed. Keep what is on screen.
    }
  }
}
