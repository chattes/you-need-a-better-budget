// One chat reply (plan section 9, loop steps 1-5). The HTTP route saves the user message and checks the limits,
// then calls runChatReply. This file talks to the provider and the tools, and saves the answer.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { addDailyUsed, dailyUsed, dayKey, type ImportCaps } from '../import/caps.ts';
import { ProviderError, type ChatMessage, type ChatProvider } from '../llm/providers.ts';
import { buildSystemPrompt, wrapData } from './prompt.ts';
import { currencyOf, localDay, runTool, TOOLS, toolInputSchema } from './tools.ts';

export const MAX_TOOL_CALLS = 8;
export const CHAT_MAX_TOKENS = 1024;
/** Plan 9 and 5.6: the model sees the last 20 user and assistant messages of the thread. */
export const HISTORY_MESSAGES = 20;
/** Shown to the model once the tool calls are used up. Not saved. */
const TOOL_LIMIT_NOTE =
  'You have used all your tool calls for this question. Answer now with the facts you already have.';
const TOOL_LIMIT_RESULT = JSON.stringify({
  error: 'The tool limit for this question is reached. Answer with what you have.'
});
const NO_ANSWER_TEXT = "I don't know. Please ask again in a different way.";

/** Sends one SSE event. Never throws. A failed write means the browser left, so the caller stops. */
export type Emit = (event: string, data: Record<string, unknown>) => Promise<void>;

export interface ChatReplyOptions {
  db: DatabaseSync;
  now: Date;
  caps: ImportCaps;
  provider: ChatProvider;
  threadId: string;
  emit: Emit;
  /** Aborted when the browser disconnects. Stops the provider call. */
  signal: AbortSignal;
}

export interface ReplyFailure {
  code: string;
  message: string;
}

/** The text a row stored for the user message, title and history. */
export function saveMessage(
  db: DatabaseSync,
  row: {
    threadId: string;
    role: 'user' | 'assistant' | 'tool';
    content: string;
    toolJson?: string | null;
    now: Date;
    id?: string;
  }
): string {
  const id = row.id ?? randomUUID();
  db.prepare(
    'INSERT INTO chat_messages (id, thread_id, role, content, tool_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(id, row.threadId, row.role, row.content, row.toolJson ?? null, row.now.toISOString());
  db.prepare('UPDATE chat_threads SET updated_at = ? WHERE id = ?').run(
    row.now.toISOString(),
    row.threadId
  );
  return id;
}

/** The last messages the model sees: user and assistant text only. Tool rows stay server-side. */
export function loadHistory(db: DatabaseSync, threadId: string): ChatMessage[] {
  const rows = db
    .prepare(
      `SELECT role, content FROM chat_messages WHERE thread_id = ? AND role IN ('user', 'assistant')
       ORDER BY created_at DESC, rowid DESC LIMIT ?`
    )
    .all(threadId, HISTORY_MESSAGES)
    .reverse();
  const messages: ChatMessage[] = rows.map((r) => ({
    role: r.role as 'user' | 'assistant',
    content: String(r.content)
  }));
  // A reply must start with the user. Drop older assistant text left at the top of the window.
  while (messages.length > 0 && messages[0]!.role !== 'user') messages.shift();
  return messages;
}

/** First 500 characters of the result JSON: the short summary sent with tool_result. */
function summaryOf(text: string): string {
  return Array.from(text).slice(0, 500).join('');
}

/** Replies for one user message. Streams text and tool events, then saves the answer (or a stopped partial). */
export async function runChatReply(opts: ChatReplyOptions): Promise<void> {
  const { db, provider, threadId, emit, signal } = opts;
  const day = dayKey(opts.now);
  const system = buildSystemPrompt({ today: localDay(opts.now), currency: currencyOf(db) });
  const toolDefs = TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: toolInputSchema(t)
  }));
  const messages = loadHistory(db, threadId);
  const messageId = randomUUID();

  let text = '';
  let toolCalls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let limitNoteSent = false;
  let failure: ReplyFailure | null = null;

  await emit('message_start', { message_id: messageId });

  try {
    for (;;) {
      if (signal.aborted) break;
      if (dailyUsed(db, day) >= opts.caps.dailyTokenCap) {
        failure = {
          code: 'cap_reached',
          message: 'The daily AI limit is reached. Try again tomorrow.'
        };
        break;
      }
      const toolsOn = toolCalls < MAX_TOOL_CALLS;
      if (!toolsOn && !limitNoteSent) {
        messages.push({ role: 'user', content: TOOL_LIMIT_NOTE });
        limitNoteSent = true;
      }

      const calls: Array<{ id: string; name: string; input: unknown }> = [];
      let roundIn = 0;
      let roundOut = 0;
      for await (const ev of provider.chat({
        system,
        messages,
        tools: toolsOn ? toolDefs : [],
        stream: true,
        maxTokens: CHAT_MAX_TOKENS,
        signal
      })) {
        if (signal.aborted) break;
        if (ev.type === 'text_delta') {
          text += ev.text;
          await emit('text_delta', { text: ev.text });
        } else if (ev.type === 'tool_call') {
          calls.push({ id: ev.id, name: ev.name, input: ev.input });
        } else {
          roundIn += ev.inputTokens;
          roundOut += ev.outputTokens;
        }
      }
      inputTokens += roundIn;
      outputTokens += roundOut;
      addDailyUsed(db, day, roundIn + roundOut, opts.now);

      if (signal.aborted || calls.length === 0 || !toolsOn) break;

      for (const call of calls) {
        const callId = call.id !== '' ? call.id : `call_${toolCalls + 1}`;
        const input = call.input ?? {};
        const inputText = JSON.stringify(input);
        if (toolCalls >= MAX_TOOL_CALLS) {
          // Over the limit inside one reply: answer the call with an error so the provider's history stays valid.
          messages.push({
            role: 'assistant',
            content: inputText,
            toolCallId: callId,
            toolName: call.name
          });
          messages.push({
            role: 'tool',
            content: TOOL_LIMIT_RESULT,
            toolCallId: callId,
            toolName: call.name
          });
          continue;
        }
        toolCalls++;
        await emit('tool_call', { id: callId, name: call.name, input });
        const outcome = runTool(call.name, input, { db, now: opts.now });
        const body = outcome.ok
          ? JSON.stringify(outcome.result)
          : JSON.stringify({ error: outcome.error });
        saveMessage(db, {
          threadId,
          role: 'tool',
          content: body,
          toolJson: JSON.stringify({ id: callId, name: call.name, ok: outcome.ok }),
          now: opts.now
        });
        messages.push({
          role: 'assistant',
          content: inputText,
          toolCallId: callId,
          toolName: call.name
        });
        messages.push({
          role: 'tool',
          content: wrapData(body),
          toolCallId: callId,
          toolName: call.name
        });
        await emit('tool_result', { id: callId, summary: summaryOf(body) });
      }
    }
  } catch (err) {
    if (signal.aborted) {
      // The browser left. The partial text is saved below.
    } else if (err instanceof ProviderError) {
      failure = { code: err.code, message: err.message };
    } else {
      // Log the error name only. Never the key, the prompt or the provider body.
      console.error('Chat reply failed:', err instanceof Error ? err.name : 'unknown');
      failure = { code: 'provider_error', message: 'The AI step failed. Try again.' };
    }
  }

  if (signal.aborted) {
    const partial = text.trimEnd();
    saveMessage(db, {
      id: messageId,
      threadId,
      role: 'assistant',
      content: partial === '' ? '[stopped]' : `${partial} [stopped]`,
      now: opts.now
    });
    return;
  }

  if (failure) {
    await emit('error', { code: failure.code, message: failure.message });
    return;
  }

  const answer = text.trim() === '' ? NO_ANSWER_TEXT : text.trim();
  saveMessage(db, { id: messageId, threadId, role: 'assistant', content: answer, now: opts.now });
  await emit('message_done', {
    message_id: messageId,
    input_tokens: inputTokens,
    output_tokens: outputTokens
  });
}
