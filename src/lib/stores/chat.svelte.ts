// Svelte wrapper for the Ask screen. The logic lives in chat-flow.ts (testable).
import * as client from '$lib/api/chat-client';
import { getLlmConfig } from '$lib/api/llm';
import { ChatFlow, type ChatState } from './chat-flow';

const flow = new ChatFlow({
  api: {
    listThreads: () => client.listThreads(),
    createThread: () => client.createThread(),
    getThread: (id) => client.getThread(id),
    deleteThread: (id) => client.deleteThread(id),
    sendMessage: (threadId, content, signal) => client.sendMessage(threadId, content, { signal }),
    getAiConfig: async () => {
      const cfg = await getLlmConfig();
      return { configured: cfg.configured, usable: cfg.usable };
    }
  }
});

function createChatStore() {
  // $state.raw: the flow replaces its state object on every change, so no deep proxy is needed.
  let snap = $state.raw<ChatState>(flow.state);
  flow.subscribe((s) => {
    snap = s;
  });

  return {
    get s(): ChatState {
      return snap;
    },
    flow
  };
}

export const chatStore = createChatStore();
