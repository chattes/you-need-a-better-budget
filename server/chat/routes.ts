// /api/chat routes (plan 5.6, 5.8). Threads are soft-deleted. Replies stream as SSE.
import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { dailyUsed, dayKey, type ImportCaps } from '../import/caps.ts';
import { getProviderSettings, KeyUnreadableError } from '../llm/config.ts';
import {
  createProvider,
  type ChatProvider,
  type FetchLike,
  type ProviderSettings
} from '../llm/providers.ts';
import { runChatReply, saveUserTurn, type Emit } from './stream.ts';
import { chatToday } from './tools.ts';

export const MAX_MESSAGE_CHARS = 2000;
export const MAX_MESSAGES_PER_THREAD = 200;
export const NEW_CHAT_TITLE = 'New chat';
const TITLE_CHARS = 40;
const SEND_BODY_LIMIT_BYTES = 16 * 1024;
const CREATE_BODY_LIMIT_BYTES = 4 * 1024;

export interface ChatDeps {
  db: DatabaseSync;
  kek: Buffer;
  now: () => Date;
  caps: ImportCaps;
  /** Network function for the real providers. Tests pass a fake. */
  fetch?: FetchLike;
  /** Replaces the real provider. Tests use the mock or the fake AI server. */
  providerFactory?: (settings: ProviderSettings) => ChatProvider;
}

type ErrorStatus = 400 | 404 | 409 | 413 | 429;

function fail(c: Context, status: ErrorStatus, code: string, message: string) {
  return c.json({ error: { code, message } }, status);
}

const CreateBody = z.strictObject({ title: z.string().trim().max(80).optional() });
// client_date: the browser's local day, YYYY-MM-DD. The server checks it (chatToday).
const SendBody = z.strictObject({ content: z.string(), client_date: z.string().max(10).optional() });

/** The first 40 characters of text, counted by character (no half emoji). */
export function titleFrom(text: string): string {
  return Array.from(text.trim()).slice(0, TITLE_CHARS).join('');
}

interface ThreadRow {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

function liveThread(db: DatabaseSync, id: string): ThreadRow | undefined {
  return db
    .prepare(
      'SELECT id, title, created_at, updated_at, deleted_at FROM chat_threads WHERE id = ? AND deleted_at IS NULL'
    )
    .get(id) as ThreadRow | undefined;
}

/** One reply at a time per thread. Set on accept, cleared when the reply ends. */
const running = new Set<string>();

export function chatRoutes(deps: ChatDeps): Hono {
  const routes = new Hono();
  const { db } = deps;
  const makeProvider =
    deps.providerFactory ?? ((s: ProviderSettings) => createProvider(s, { fetch: deps.fetch }));

  routes.get('/threads', (c) => {
    const rows = db
      .prepare(
        'SELECT id, title, updated_at FROM chat_threads WHERE deleted_at IS NULL ORDER BY updated_at DESC, rowid DESC'
      )
      .all();
    return c.json({
      threads: rows.map((r) => ({
        id: String(r.id),
        title: String(r.title),
        updated_at: String(r.updated_at)
      }))
    });
  });

  routes.post(
    '/threads',
    bodyLimit({
      maxSize: CREATE_BODY_LIMIT_BYTES,
      onError: (c) => fail(c, 413, 'invalid_input', 'Body is too large.')
    }),
    async (c) => {
      const text = await c.req.text();
      let json: unknown = {};
      if (text.trim() !== '') {
        try {
          json = JSON.parse(text);
        } catch {
          return fail(c, 400, 'invalid_input', 'Body must be JSON.');
        }
      }
      const parsed = CreateBody.safeParse(json);
      if (!parsed.success)
        return fail(c, 400, 'invalid_input', 'Body can only hold a title of up to 80 characters.');
      const now = deps.now().toISOString();
      const id = randomUUID();
      const title =
        parsed.data.title && parsed.data.title !== '' ? parsed.data.title : NEW_CHAT_TITLE;
      db.prepare(
        'INSERT INTO chat_threads (id, title, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, NULL)'
      ).run(id, title, now, now);
      return c.json({ id, title, created_at: now }, 201);
    }
  );

  routes.get('/threads/:id', (c) => {
    const thread = liveThread(db, c.req.param('id'));
    if (!thread) return fail(c, 404, 'not_found', 'No such chat.');
    // Tool rows stay on the server (plan 5.6).
    const rows = db
      .prepare(
        `SELECT id, role, content, created_at FROM chat_messages WHERE thread_id = ? AND role IN ('user', 'assistant')
         ORDER BY created_at, rowid`
      )
      .all(thread.id);
    return c.json({
      id: thread.id,
      title: thread.title,
      messages: rows.map((r) => ({
        id: String(r.id),
        role: String(r.role),
        content: String(r.content),
        created_at: String(r.created_at)
      }))
    });
  });

  routes.delete('/threads/:id', (c) => {
    const id = c.req.param('id');
    const thread = liveThread(db, id);
    if (!thread) return fail(c, 404, 'not_found', 'No such chat.');
    if (running.has(id))
      return fail(
        c,
        409,
        'conflict',
        'A reply is still running in this chat. Wait for it to finish.'
      );
    db.prepare('UPDATE chat_threads SET deleted_at = ? WHERE id = ?').run(
      deps.now().toISOString(),
      id
    );
    return c.json({ deleted: true });
  });

  routes.post(
    '/threads/:id/messages',
    bodyLimit({
      maxSize: SEND_BODY_LIMIT_BYTES,
      onError: (c) => fail(c, 413, 'invalid_input', 'Message is too large.')
    }),
    async (c) => {
      const threadId = c.req.param('id');
      let json: unknown;
      try {
        json = await c.req.json();
      } catch {
        return fail(c, 400, 'invalid_input', 'Body must be JSON.');
      }
      const parsed = SendBody.safeParse(json);
      if (!parsed.success)
        return fail(c, 400, 'invalid_input', 'Send {"content": "your question"}.');
      const content = parsed.data.content.trim();
      if (content === '') return fail(c, 400, 'invalid_input', 'Type a question first.');
      if (Array.from(content).length > MAX_MESSAGE_CHARS) {
        return fail(
          c,
          400,
          'invalid_input',
          `Message is too long. Limit is ${MAX_MESSAGE_CHARS} characters.`
        );
      }

      const thread = liveThread(db, threadId);
      if (!thread) return fail(c, 404, 'not_found', 'No such chat.');
      if (running.has(threadId)) {
        return fail(
          c,
          409,
          'conflict',
          'A reply is still running in this chat. Wait for it to finish.'
        );
      }
      const count = db
        .prepare(
          "SELECT COUNT(*) AS n FROM chat_messages WHERE thread_id = ? AND role IN ('user', 'assistant')"
        )
        .get(threadId);
      if (Number(count?.n ?? 0) >= MAX_MESSAGES_PER_THREAD) {
        return fail(c, 409, 'conflict', 'This chat is full. Start a new chat to keep asking.');
      }

      let settings: ProviderSettings | null;
      try {
        settings = getProviderSettings(db, deps.kek);
      } catch (err) {
        if (err instanceof KeyUnreadableError) {
          return fail(
            c,
            409,
            'ai_not_configured',
            'Your saved AI key cannot be read. Enter it again in Settings > AI.'
          );
        }
        throw err;
      }
      if (!settings)
        return fail(c, 409, 'ai_not_configured', 'Chat needs an AI key. Add one in Settings > AI.');

      const now = deps.now();
      const today = chatToday(parsed.data.client_date, now);
      if (dailyUsed(db, dayKey(now)) >= deps.caps.dailyTokenCap) {
        return fail(c, 429, 'cap_reached', 'The daily AI limit is reached. Try again tomorrow.');
      }

      // Synchronous from here to the save: no other request can start a reply on this thread in between.
      const userCount = db
        .prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE thread_id = ? AND role = 'user'")
        .get(threadId);
      const provider = makeProvider(settings);
      // The question and the title (first question only) are written in one transaction.
      saveUserTurn(db, {
        threadId,
        content,
        now,
        title: Number(userCount?.n ?? 0) === 0 ? titleFrom(content) : null
      });
      running.add(threadId);

      const reply = streamSSE(c, async (stream) => {
        const abort = new AbortController();
        const stop = () => abort.abort();
        // Browser left: stop the provider call. The partial answer is saved by runChatReply.
        stream.onAbort(stop);
        c.req.raw.signal.addEventListener('abort', stop, { once: true });
        const emit: Emit = async (event, data) => {
          try {
            await stream.writeSSE({ event, data: JSON.stringify(data) });
          } catch {
            abort.abort();
          }
        };
        try {
          await runChatReply({
            db,
            now,
            today,
            caps: deps.caps,
            provider,
            threadId,
            emit,
            signal: abort.signal
          });
        } catch (err) {
          // Log the error name only. Fixed text goes to the browser.
          console.error('Chat reply failed:', err instanceof Error ? err.name : 'unknown');
          await emit('error', {
            code: 'provider_error',
            message: 'The chat stopped unexpectedly. Try again.'
          });
        } finally {
          running.delete(threadId);
        }
      });
      // Stop proxies (nginx) from holding the stream back: no buffering, no caching, no transforms.
      // Set after streamSSE, which writes its own Cache-Control.
      reply.headers.set('X-Accel-Buffering', 'no');
      reply.headers.set('Cache-Control', 'no-cache, no-transform');
      return reply;
    }
  );

  return routes;
}
