// One chat reply (plan section 9, loop steps 1-5). The HTTP route saves the user message and checks the limits,
// then calls runChatReply. This file talks to the provider and the tools, and saves the answer.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { addDailyUsed, dailyUsed, dayKey, type ImportCaps } from '../import/caps.ts';
import { ProviderError, type ChatMessage, type ChatProvider } from '../llm/providers.ts';
import { buildSystemPrompt, wrapData } from './prompt.ts';
import { currencyOf, runTool, TOOLS, toolInputSchema } from './tools.ts';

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
  /** The user's local day, YYYY-MM-DD (see chatToday in tools.ts). Used for the prompt and tool defaults. */
  today: string;
  caps: ImportCaps;
  provider: ChatProvider;
  threadId: string;
  emit: Emit;
  /** Aborted when the browser disconnects. Stops the provider call. */
  signal: AbortSignal;
}

/** One row to write. */
export interface SaveRow {
  id?: string;
  threadId: string;
  role: 'user' | 'assistant' | 'tool';
  content: string;
  toolJson?: string | null;
  now: Date;
}

/**
 * Runs fn inside BEGIN IMMEDIATE … COMMIT. If fn throws, everything it wrote is rolled back,
 * so no half-saved turn is ever left behind.
 */
export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  let result: T;
  try {
    result = fn();
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The original error is the one to report.
    }
    throw err;
  }
  return result;
}

/** Inserts rows and bumps each thread's updated_at. Call inside inTransaction. Returns the row ids. */
function insertRows(db: DatabaseSync, rows: SaveRow[]): string[] {
  const ids: string[] = [];
  for (const row of rows) {
    const id = row.id ?? randomUUID();
    db.prepare(
      'INSERT INTO chat_messages (id, thread_id, role, content, tool_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(id, row.threadId, row.role, row.content, row.toolJson ?? null, row.now.toISOString());
    db.prepare('UPDATE chat_threads SET updated_at = ? WHERE id = ?').run(
      row.now.toISOString(),
      row.threadId
    );
    ids.push(id);
  }
  return ids;
}

/** Writes all rows in ONE transaction. Returns the row ids. */
export function saveRows(db: DatabaseSync, rows: SaveRow[]): string[] {
  return inTransaction(db, () => insertRows(db, rows));
}

/**
 * The user's question, saved with the thread title (first question only), in ONE transaction.
 * A failure in either write leaves neither.
 */
export function saveUserTurn(
  db: DatabaseSync,
  row: { threadId: string; content: string; now: Date; title: string | null }
): string {
  return inTransaction(db, () => {
    if (row.title !== null) {
      db.prepare('UPDATE chat_threads SET title = ? WHERE id = ?').run(row.title, row.threadId);
    }
    return insertRows(db, [{ threadId: row.threadId, role: 'user', content: row.content, now: row.now }])[0]!;
  });
}

export interface ReplyFailure {
  code: string;
  message: string;
}

/** One row, in its own transaction. */
export function saveMessage(db: DatabaseSync, row: SaveRow): string {
  return saveRows(db, [row])[0]!;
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

/** Rough token count from characters (same rule as the providers' estimates: 4 characters ≈ 1 token). */
function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

/** Replies for one user message. Streams text and tool events, then saves the answer (or a stopped partial). */
export async function runChatReply(opts: ChatReplyOptions): Promise<void> {
  const { db, provider, threadId, emit, signal } = opts;
  const day = dayKey(opts.now);
  const system = buildSystemPrompt({ today: opts.today, currency: currencyOf(db) });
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
  // Tool rows wait here and are written with the final answer, in one transaction.
  const toolRows: SaveRow[] = [];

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
      const toolDefsForRound = toolsOn ? toolDefs : [];
      let roundIn = 0;
      let roundOut = 0;
      let roundText = '';
      let roundToolChars = 0;
      let roundUsage = false;
      const roundInputChars = JSON.stringify({ system, messages, tools: toolDefsForRound }).length;
      try {
        for await (const ev of provider.chat({
          system,
          messages,
          tools: toolDefsForRound,
          stream: true,
          maxTokens: CHAT_MAX_TOKENS,
          signal
        })) {
          if (signal.aborted) break;
          if (ev.type === 'text_delta') {
            text += ev.text;
            roundText += ev.text;
            await emit('text_delta', { text: ev.text });
          } else if (ev.type === 'tool_call') {
            calls.push({ id: ev.id, name: ev.name, input: ev.input });
            roundToolChars += JSON.stringify(ev.input ?? {}).length;
          } else {
            roundIn += ev.inputTokens;
            roundOut += ev.outputTokens;
            roundUsage = true;
          }
        }
      } finally {
        // Count the round even when it was stopped or failed. The provider sends usage only at the
        // end, so without it we estimate from characters and the daily cap still moves.
        const inTokens = roundUsage ? roundIn : estimateTokens(roundInputChars);
        const outTokens = roundUsage ? roundOut : estimateTokens(roundText.length + roundToolChars);
        inputTokens += inTokens;
        outputTokens += outTokens;
        addDailyUsed(db, day, inTokens + outTokens, opts.now);
      }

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
        const outcome = runTool(call.name, input, { db, now: opts.now, today: opts.today });
        const body = outcome.ok
          ? JSON.stringify(outcome.result)
          : JSON.stringify({ error: outcome.error });
        toolRows.push({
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
    saveRows(db, [
      ...toolRows,
      {
        id: messageId,
        threadId,
        role: 'assistant',
        content: partial === '' ? '[stopped]' : `${partial} [stopped]`,
        now: opts.now
      }
    ]);
    return;
  }

  if (failure) {
    if (toolRows.length > 0) saveRows(db, toolRows);
    await emit('error', { code: failure.code, message: failure.message });
    return;
  }

  const answer = text.trim() === '' ? NO_ANSWER_TEXT : text.trim();
  saveRows(db, [
    ...toolRows,
    { id: messageId, threadId, role: 'assistant', content: answer, now: opts.now }
  ]);
  await emit('message_done', {
    message_id: messageId,
    input_tokens: inputTokens,
    output_tokens: outputTokens
  });
}
