// AI key settings API (plan 5.4). The key goes out once, in PUT. It never comes back.
import { apiJson, type Fetcher } from '$lib/storage/api';

export const LLM_PROVIDERS = ['anthropic', 'openai_compatible'] as const;
export type LlmProvider = (typeof LLM_PROVIDERS)[number];

/** What the server answers for GET and PUT /api/llm/config. There is no key field. */
export interface LlmConfig {
  configured: boolean;
  provider: LlmProvider | null;
  base_url: string | null;
  model: string | null;
  key_last4: string | null;
  /** False when no key is saved, or when the saved key cannot be read (APP_SECRET changed). */
  usable: boolean;
  /** Set only when the saved key cannot be read. */
  error?: { code: 'key_unreadable'; message: string };
}

/** Body for PUT. An empty api_key keeps the key already saved on the server. */
export interface LlmConfigInput {
  provider: LlmProvider;
  base_url: string;
  model: string;
  api_key: string;
}

export interface LlmTestResult {
  ok: true;
  model: string;
  latency_ms: number;
}

export function getLlmConfig(fetcher?: Fetcher): Promise<LlmConfig> {
  return apiJson<LlmConfig>('/llm/config', {}, fetcher);
}

export function saveLlmConfig(input: LlmConfigInput, fetcher?: Fetcher): Promise<LlmConfig> {
  return apiJson<LlmConfig>(
    '/llm/config',
    { method: 'PUT', body: JSON.stringify(input) },
    fetcher
  );
}

export function deleteLlmConfig(fetcher?: Fetcher): Promise<{ configured: false }> {
  return apiJson<{ configured: false }>('/llm/config', { method: 'DELETE' }, fetcher);
}

/** Sends one fixed test call to the saved provider. Throws ApiError with the server's plain message on failure. */
export function testLlmConnection(fetcher?: Fetcher): Promise<LlmTestResult> {
  return apiJson<LlmTestResult>('/llm/test', { method: 'POST', body: '{}' }, fetcher);
}
