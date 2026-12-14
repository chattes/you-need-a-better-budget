// Chat screen logic with a fake server. No network, no Svelte.
import { describe, expect, it, vi } from 'vitest';
import { ApiError, NetworkError } from '$lib/storage/api';
import type { ChatMessageView, ChatStreamEvent, ChatThreadView } from '$lib/api/chat-client';
import { COPY } from '$lib/components/chat/copy';
import { ChatFlow, MAX_QUESTION_CHARS, type ChatApi } from '$lib/stores/chat-flow';

interface FakeServer {
  threads: Map<string, ChatThreadView>;
  nextId: number;
  aiConfigured: boolean;
  /** Plays one reply. Each call of sendMessage gets the next script. */
  scripts: Array<
    (signal: AbortSignal, save: (text: string) => void) => AsyncGenerator<ChatStreamEvent>
  >;
}

function fakeApi(server: FakeServer): ChatApi {
  return {
    listThreads: async () => ({
      threads: [...server.threads.values()].map((t) => ({
        id: t.id,
        title: t.title,
        updated_at: 'now'
      }))
    }),
    createThread: async () => {
      const id = `t${++server.nextId}`;
      server.threads.set(id, { id, title: 'New chat', messages: [] });
      return { id, title: 'New chat' };
    },
    getThread: async (id) => {
      const t = server.threads.get(id);
      if (!t) throw new ApiError(404, 'not_found', 'No such chat.');
      return { ...t, messages: [...t.messages] };
    },
    deleteThread: async (id) => {
      server.threads.delete(id);
      return { deleted: true };
    },
    sendMessage: (threadId, content, signal) => {
      const thread = server.threads.get(threadId)!;
      const userRow: ChatMessageView = {
        id: `u${thread.messages.length}`,
        role: 'user',
        content,
        created_at: 'now'
      };
      thread.messages.push(userRow);
      if (!server.aiConfigured) {
        thread.messages.pop();
        throw new ApiError(
          409,
          'ai_not_configured',
          'Chat needs an AI key. Add one in Settings > AI.'
        );
      }
      const script = server.scripts.shift()!;
      const save = (text: string) =>
        thread.messages.push({
          id: `a${thread.messages.length}`,
          role: 'assistant',
          content: text,
          created_at: 'now'
        });
      return script(signal, save);
    },
    getAiConfig: async () => ({ configured: server.aiConfigured, usable: server.aiConfigured })
  };
}

function server(): FakeServer {
  return { threads: new Map(), nextId: 0, aiConfigured: true, scripts: [] };
}

async function* reply(events: ChatStreamEvent[]): AsyncGenerator<ChatStreamEvent> {
  for (const e of events) yield e;
}

function flowWith(s: FakeServer) {
  return new ChatFlow({ api: fakeApi(s), sleep: async () => undefined });
}

describe('ChatFlow: send and reply', () => {
  it('creates a chat on the first send, streams the answer, then shows what the server saved', async () => {
    const s = server();
    s.scripts.push((_signal, save) => {
      save('You spent $85.00.');
      return reply([
        { type: 'message_start', messageId: 'm' },
        { type: 'text_delta', text: 'You spent ' },
        { type: 'text_delta', text: '$85.00.' },
        { type: 'message_done', messageId: 'm', inputTokens: 1, outputTokens: 1 }
      ]);
    });
    const flow = flowWith(s);
    await flow.send('  How much did I spend?  ');

    const st = flow.state;
    expect(st.activeId).toBe('t1');
    expect(st.streaming).toBe(false);
    expect(st.pendingQuestion).toBeNull();
    expect(st.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(st.messages[0]!.content).toBe('How much did I spend?');
    expect(st.messages[1]!.content).toBe('You spent $85.00.');
    expect(st.error).toBeNull();
    expect(st.lastQuestion).toBe('How much did I spend?');
  });

  it('shows the question and the answer text while the reply streams', async () => {
    const s = server();
    s.scripts.push(() =>
      reply([
        { type: 'text_delta', text: 'Part A. ' },
        { type: 'text_delta', text: 'Part B.' }
      ])
    );
    const flow = flowWith(s);
    const seen: Array<{ q: string | null; text: string; streaming: boolean }> = [];
    flow.subscribe((st) =>
      seen.push({ q: st.pendingQuestion, text: st.pendingText, streaming: st.streaming })
    );
    await flow.send('hi');
    expect(seen.some((x) => x.streaming && x.q === 'hi' && x.text === 'Part A. Part B.')).toBe(
      true
    );
    expect(flow.state.pendingText).toBe('');
  });

  it('a tool shows a friendly label while it runs, then the label goes away', async () => {
    const s = server();
    s.scripts.push(() =>
      reply([
        { type: 'tool_call', id: 'c1', name: 'spending_by_category' },
        { type: 'tool_result', id: 'c1', summary: '{}' },
        { type: 'text_delta', text: 'Done.' }
      ])
    );
    const flow = flowWith(s);
    const labels: Array<string | null> = [];
    flow.subscribe((st) => labels.push(st.toolLabel));
    await flow.send('spend');
    expect(labels).toContain(COPY.toolLabels.spending_by_category);
    expect(flow.state.toolLabel).toBeNull();
  });

  it('no AI key: the card state is missing, the question is not kept, and the server message is shown', async () => {
    const s = server();
    s.aiConfigured = false;
    const flow = flowWith(s);
    await flow.send('hello');
    expect(flow.state.aiState).toBe('missing');
    expect(flow.state.error).toBe('Chat needs an AI key. Add one in Settings > AI.');
    expect(flow.state.messages).toEqual([]);
  });

  it('a network failure gives the plain network message', async () => {
    const s = server();
    const api = fakeApi(s);
    const flow = new ChatFlow({
      api: {
        ...api,
        sendMessage: () => {
          throw new NetworkError();
        }
      },
      sleep: async () => undefined
    });
    await flow.send('hello');
    expect(flow.state.error).toBe(COPY.networkError);
    expect(flow.state.streaming).toBe(false);
  });

  it('a cap_reached error event gives the daily-limit words', async () => {
    const s = server();
    s.scripts.push(() => reply([{ type: 'error', code: 'cap_reached', message: 'server words' }]));
    const flow = flowWith(s);
    await flow.send('hi');
    expect(flow.state.error).toBe(COPY.capReached);
  });

  it('stop: the answer so far is kept by the server and shown after the reload', async () => {
    const s = server();
    s.scripts.push(async function* (signal, save) {
      yield { type: 'text_delta', text: 'Half an ' };
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true })
      );
      save('Half an answer [stopped]');
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });
    const flow = flowWith(s);
    const run = flow.send('long one');
    await vi.waitFor(() => expect(flow.state.pendingText).toBe('Half an '));
    flow.stop();
    await run;
    expect(flow.state.error).toBeNull();
    expect(flow.state.messages.at(-1)?.content).toBe('Half an answer [stopped]');
    expect(flow.state.streaming).toBe(false);
  });

  it('a second send while one runs is refused with a plain message', async () => {
    const s = server();
    // eslint-disable-next-line require-yield -- the call ends with AbortError before any event, like a refused fetch.
    s.scripts.push(async function* (signal) {
      // Like fetch: a signal that is already aborted (or aborts later) ends the call with AbortError.
      if (!signal.aborted)
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true })
        );
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });
    const flow = flowWith(s);
    const first = flow.send('one');
    await vi.waitFor(() => expect(flow.state.streaming).toBe(true));
    await flow.send('two');
    expect(flow.state.error).toBe(COPY.busy);
    flow.stop();
    await first;
  });

  it('empty and too-long questions are refused before any call', async () => {
    const s = server();
    const flow = flowWith(s);
    await flow.send('   ');
    expect(flow.state.error).toBe(COPY.emptyQuestion);
    await flow.send('x'.repeat(MAX_QUESTION_CHARS + 1));
    expect(flow.state.error).toBe(COPY.tooLong);
    expect(s.threads.size).toBe(0);
  });

  it('Try again puts the last question back and clears the error', async () => {
    const s = server();
    s.aiConfigured = false;
    const flow = flowWith(s);
    await flow.send('what about my goals');
    expect(flow.state.error).not.toBeNull();
    expect(flow.takeLastQuestion()).toBe('what about my goals');
    expect(flow.state.error).toBeNull();
  });
});

describe('ChatFlow: threads', () => {
  it('opens a saved thread, starts a new chat, and removes a thread', async () => {
    const s = server();
    s.threads.set('old', {
      id: 'old',
      title: 'Old talk',
      messages: [{ id: 'x', role: 'user', content: 'hey', created_at: 'then' }]
    });
    s.nextId = 5;
    const flow = flowWith(s);
    await flow.refreshThreads();
    expect(flow.state.threads.map((t) => t.title)).toEqual(['Old talk']);

    await flow.openThread('old');
    expect(flow.state.activeId).toBe('old');
    expect(flow.state.messages[0]!.content).toBe('hey');

    flow.newChat();
    expect(flow.state.activeId).toBeNull();
    expect(flow.state.messages).toEqual([]);

    await flow.openThread('old');
    await flow.removeThread('old');
    expect(flow.state.activeId).toBeNull();
    expect(flow.state.threads).toEqual([]);
  });

  it('refreshAi: a saved usable key means ready; none means missing', async () => {
    const s = server();
    const flow = flowWith(s);
    await flow.refreshAi();
    expect(flow.state.aiState).toBe('ready');
    s.aiConfigured = false;
    await flow.refreshAi();
    expect(flow.state.aiState).toBe('missing');
  });
});
