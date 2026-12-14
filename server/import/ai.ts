// One AI call, collected to text. Every call goes through the provider layer (llm/providers.ts).
import { PROVIDER_TIMEOUT_MS, type ChatProvider } from '../llm/providers.ts';

export interface AiReply {
  text: string;
  inputTokens: number;
  outputTokens: number;
}

/** Rough token count when the provider gives none: 4 characters per token. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export async function askAi(provider: ChatProvider, system: string, user: string, maxTokens: number): Promise<AiReply> {
  let text = '';
  let inputTokens = 0;
  let outputTokens = 0;
  const stream = provider.chat({
    system,
    messages: [{ role: 'user', content: user }],
    tools: [],
    stream: false,
    maxTokens,
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  });
  for await (const event of stream) {
    if (event.type === 'text_delta') text += event.text;
    else if (event.type === 'done') {
      inputTokens = event.inputTokens;
      outputTokens = event.outputTokens;
    }
  }
  // Use the provider's usage when it has one; estimate otherwise.
  if (!inputTokens) inputTokens = estimateTokens(system + user);
  if (!outputTokens) outputTokens = estimateTokens(text);
  return { text, inputTokens, outputTokens };
}

/** The first JSON object or array in a model reply, parsed. Null when there is none. */
export function extractJson(text: string): unknown {
  const start = text.search(/[[{]/);
  if (start < 0) return null;
  const open = text[start];
  const close = open === '[' ? ']' : '}';
  const end = text.lastIndexOf(close);
  if (end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}
