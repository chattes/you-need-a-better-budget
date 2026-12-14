// Types for scripts/fake-llm-server.mjs (used by the server tests). The fake AI is not a real AI.
export interface FakeLlm {
  port: number;
  baseUrl: string;
  close: () => Promise<void>;
}

export function startFakeLlm(options?: { port?: number; now?: () => Date }): Promise<FakeLlm>;
export function decide(body: unknown, now?: Date): { text?: string; toolCall?: { name: string; arguments: unknown } };
