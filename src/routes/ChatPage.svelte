<script lang="ts">
  import { onMount } from 'svelte';
  import { Plus, Trash2, Menu } from 'lucide-svelte';
  import { chatStore } from '$lib/stores/chat.svelte';
  import ChatThread from '$lib/components/chat/ChatThread.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import { COPY } from '$lib/components/chat/copy';

  const flow = chatStore.flow;
  const s = $derived(chatStore.s);

  // On small screens the list of chats opens over the chat. On wide screens it is always shown.
  let listOpen = $state(false);

  onMount(() => {
    void flow.refreshAi();
    void flow.refreshThreads();
  });

  function remove(id: string, title: string) {
    if (typeof window !== 'undefined' && !window.confirm(`${COPY.deleteConfirm}\n\n${title}`))
      return;
    void flow.removeThread(id);
  }

  function open(id: string) {
    listOpen = false;
    void flow.openThread(id);
  }
</script>

<header class="page-header">
  <h1>{COPY.pageTitle}</h1>
  <p class="muted">{COPY.pageIntro}</p>
</header>

<div class="layout">
  <button
    class="menu-toggle"
    type="button"
    aria-expanded={listOpen}
    onclick={() => (listOpen = !listOpen)}
  >
    <Menu size={16} />
    {COPY.menu}
  </button>

  <aside class="chats" class:open={listOpen} aria-label={COPY.chatsTitle}>
    <div class="chats-head">
      <h2>{COPY.chatsTitle}</h2>
      <Button onclick={() => flow.newChat()} disabled={s.streaming}>
        <Plus size={16} />
        {COPY.newChat}
      </Button>
    </div>
    {#if s.threads.length === 0}
      <p class="muted">{COPY.noChats}</p>
    {/if}
    <ul>
      {#each s.threads as thread (thread.id)}
        <li class:active={thread.id === s.activeId}>
          <button
            class="thread"
            type="button"
            disabled={s.streaming && thread.id !== s.activeId}
            onclick={() => open(thread.id)}
          >
            {thread.title}
          </button>
          <button
            class="icon"
            type="button"
            aria-label={COPY.deleteChat}
            title={COPY.deleteChat}
            disabled={s.streaming}
            onclick={() => remove(thread.id, thread.title)}
          >
            <Trash2 size={16} />
          </button>
        </li>
      {/each}
    </ul>
  </aside>

  <section class="main">
    <ChatThread />
  </section>
</div>

<style>
  .page-header {
    margin-bottom: var(--space-4);
  }
  .page-header h1 {
    margin: 0 0 var(--space-1);
  }
  .page-header p,
  .muted {
    margin: 0;
    color: var(--color-text-secondary);
  }
  .layout {
    display: grid;
    grid-template-columns: 15rem 1fr;
    gap: var(--space-4);
    align-items: start;
  }
  .menu-toggle {
    display: none;
  }
  .chats {
    background: var(--color-surface);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-card);
    padding: var(--space-3);
  }
  .chats-head {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    margin-bottom: var(--space-3);
  }
  .chats h2 {
    font-size: var(--font-size-base);
    margin: 0;
  }
  .chats ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }
  .chats li {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    border-radius: var(--radius-sm);
  }
  .chats li.active {
    background: var(--color-bg, #f5f5f5);
  }
  .thread {
    flex: 1;
    text-align: left;
    border: none;
    background: none;
    padding: var(--space-2);
    cursor: pointer;
    font: inherit;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .icon {
    border: none;
    background: none;
    padding: var(--space-1);
    cursor: pointer;
  }
  .icon:disabled,
  .thread:disabled {
    opacity: 0.5;
    cursor: default;
  }
  @media (max-width: 720px) {
    .layout {
      grid-template-columns: 1fr;
    }
    .menu-toggle {
      display: inline-flex;
      align-items: center;
      gap: var(--space-2);
      align-self: flex-start;
      border: 1px solid var(--color-border, #ccc);
      background: var(--color-surface);
      border-radius: var(--radius-sm);
      padding: var(--space-2) var(--space-3);
      cursor: pointer;
    }
    .chats {
      display: none;
    }
    .chats.open {
      display: block;
    }
  }
</style>
