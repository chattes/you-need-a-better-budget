/* global console, process */
// Fake OpenAI-compatible AI for tests and local dev. It is NOT a real AI and it holds no secrets.
// It listens on 127.0.0.1 only. Run it with: node scripts/fake-llm-server.mjs 9911
// Then use base URL http://127.0.0.1:9911/v1 in Settings > AI (any key of 8+ characters).
//
// Scripted behaviour (plain rules, so tests can predict it):
// - Import categorising (system prompt mentions "categorise bank transactions"): returns a valid JSON array.
//   Every row gets the first listed category, expense for negative amounts, income otherwise.
// - Chat, last user message contains "spend": calls spending_by_category for this month. After the tool
//   result, answers in one sentence that quotes the tool's display text.
// - Chat, last user message contains "afford": calls can_i_afford with the amount found in the text.
// - Any other chat message: a plain reply, "I am a fake AI for tests."
import http from 'node:http';
import { pathToFileURL } from 'node:url';

const CHUNK_CHARS = 12;

function localDay(date) {
  return date.toLocaleDateString('en-CA');
}

function monthBounds(date) {
  const day = localDay(date);
  const [y, m] = day.slice(0, 7).split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const month = day.slice(0, 7);
  return { start: `${month}-01`, end: `${month}-${String(last).padStart(2, '0')}` };
}

function textOf(message) {
  return typeof message?.content === 'string' ? message.content : '';
}

/** The tool result text with the <budget_data> wrapper removed. */
function toolPayload(content) {
  const inner = content.replace(/^\s*<budget_data>\s*/, '').replace(/\s*<\/budget_data>\s*$/, '');
  try {
    return JSON.parse(inner);
  } catch {
    return {};
  }
}

function nameOfCall(messages, toolCallId) {
  for (const m of messages) {
    for (const call of m.tool_calls ?? []) {
      if (call.id === toolCallId) return call.function?.name ?? '';
    }
  }
  return '';
}

function answerFromTool(name, payload) {
  if (payload.error) return "I don't know. The tool could not find that.";
  if (name === 'spending_by_category') {
    return `You spent ${payload.total_spent?.display ?? 'nothing'} from ${payload.range?.start ?? '?'} to ${payload.range?.end ?? '?'}.`;
  }
  if (name === 'can_i_afford') {
    const fit = payload.enough_remaining ? 'You have enough left.' : 'You do not have enough left.';
    return `This costs ${payload.amount?.display ?? '?'}. Remaining is ${payload.remaining?.display ?? '?'}. ${fit}`;
  }
  const first = JSON.stringify(payload).match(/"display":"([^"]+)"/);
  return first ? `Here is what I found: ${first[1]}.` : "I don't know.";
}

/** Decides what the fake model does. Returns { text } or { toolCall: { name, arguments } }. */
export function decide(body, now = new Date()) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const system = textOf(messages.find((m) => m.role === 'system'));
  if (system.includes('categorise bank transactions')) {
    const user = messages.filter((m) => m.role === 'user').pop();
    let payload = {};
    try {
      payload = JSON.parse(textOf(user));
    } catch {
      payload = {};
    }
    const firstCategory = payload.categories?.[0]?.id ?? null;
    const rows = (payload.rows ?? []).map((r) => ({
      i: r.i,
      type: Number(r.amount) < 0 ? 'expense' : 'income',
      category_id: firstCategory,
      flags: [],
      confidence: 0.9,
    }));
    return { text: JSON.stringify(rows) };
  }

  const lastUser = messages.map((m, i) => ({ m, i })).filter((x) => x.m.role === 'user').pop();
  const userText = textOf(lastUser?.m);
  const toolsOffered = new Set((body.tools ?? []).map((t) => t.function?.name));
  const after = lastUser ? messages.slice(lastUser.i + 1) : [];
  const toolResults = after.filter((m) => m.role === 'tool');

  if (toolResults.length > 0) {
    const last = toolResults[toolResults.length - 1];
    const name = nameOfCall(messages, last.tool_call_id);
    return { text: answerFromTool(name, toolPayload(textOf(last))) };
  }

  if (/spend/i.test(userText) && toolsOffered.has('spending_by_category')) {
    return { toolCall: { name: 'spending_by_category', arguments: monthBounds(now) } };
  }

  if (/afford/i.test(userText) && toolsOffered.has('can_i_afford')) {
    const match = userText.match(/(\d[\d,]*(?:\.\d{1,2})?)/);
    if (match) {
      const cents = Math.round(Number(match[1].replace(/,/g, '')) * 100);
      return { toolCall: { name: 'can_i_afford', arguments: { amount_cents: cents } } };
    }
  }

  return { text: 'I am a fake AI for tests.' };
}

function usageFor(messages, text) {
  return {
    prompt_tokens: Math.max(1, Math.ceil(JSON.stringify(messages).length / 4)),
    completion_tokens: Math.max(1, Math.ceil(text.length / 4)),
  };
}

function splitText(text) {
  const chunks = [];
  for (let i = 0; i < text.length; i += CHUNK_CHARS) chunks.push(text.slice(i, i + CHUNK_CHARS));
  return chunks;
}

function writeChunk(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function streamAnswer(res, decision, messages) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
  writeChunk(res, { id: 'fake', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] });
  if (decision.toolCall) {
    const args = JSON.stringify(decision.toolCall.arguments);
    writeChunk(res, {
      id: 'fake',
      object: 'chat.completion.chunk',
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, id: 'call_fake_1', type: 'function', function: { name: decision.toolCall.name, arguments: args } }],
          },
          finish_reason: null,
        },
      ],
    });
    writeChunk(res, { id: 'fake', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
    writeChunk(res, { id: 'fake', object: 'chat.completion.chunk', choices: [], usage: usageFor(messages, args) });
  } else {
    for (const piece of splitText(decision.text)) {
      writeChunk(res, { id: 'fake', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] });
    }
    writeChunk(res, { id: 'fake', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    writeChunk(res, { id: 'fake', object: 'chat.completion.chunk', choices: [], usage: usageFor(messages, decision.text) });
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

function jsonAnswer(res, decision, messages) {
  const message = decision.toolCall
    ? {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_fake_1',
            type: 'function',
            function: { name: decision.toolCall.name, arguments: JSON.stringify(decision.toolCall.arguments) },
          },
        ],
      }
    : { role: 'assistant', content: decision.text };
  const text = decision.text ?? JSON.stringify(decision.toolCall?.arguments ?? {});
  const body = {
    id: 'fake',
    object: 'chat.completion',
    choices: [{ index: 0, message, finish_reason: decision.toolCall ? 'tool_calls' : 'stop' }],
    usage: usageFor(messages, text),
  };
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/**
 * Starts the fake AI on 127.0.0.1. Port 0 picks a free port (tests use that).
 * Returns the base URL to use in Settings > AI, the real port and a close function.
 */
export function startFakeLlm({ port = 0, now = () => new Date() } = {}) {
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Not found in the fake AI.' } }));
      return;
    }
    if (!String(req.headers.authorization ?? '').startsWith('Bearer ')) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Missing key in the fake AI.' } }));
      return;
    }
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 5 * 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Body must be JSON.' } }));
        return;
      }
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const decision = decide(body, now());
      if (body.stream) streamAnswer(res, decision, messages);
      else jsonAnswer(res, decision, messages);
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      const realPort = typeof address === 'object' && address ? address.port : port;
      resolve({
        port: realPort,
        baseUrl: `http://127.0.0.1:${realPort}/v1`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

// Run from the command line: node scripts/fake-llm-server.mjs [port]
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2] ?? 9911);
  startFakeLlm({ port }).then((fake) => {
    console.log(`fake AI (not real) on ${fake.baseUrl}`);
  });
}
