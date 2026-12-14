<script lang="ts">
  import { tick } from 'svelte';
  import { chatStore } from '$lib/stores/chat.svelte';
  import { MAX_QUESTION_CHARS } from '$lib/stores/chat-flow';
  import Button from '$lib/components/ui/Button.svelte';
  import MessageBubble from './MessageBubble.svelte';
  import { COPY } from './copy';

  const flow = chatStore.flow;
  const s = $derived(chatStore.s);

  let draft = $state('');
  let scroller: HTMLDivElement | undefined = $state();
  // True while the reader is at the bottom. A scroll up turns auto-scroll off until they return.
  let stick = $state(true);

  const busy = $derived(s.streaming);
  const aiMissing = $derived(s.aiState === 'missing');
  const empty = $derived(s.messages.length === 0 && s.pendingQuestion === null);
  const tooLong = $derived(Array.from(draft).length > MAX_QUESTION_CHARS);

  function submit() {
    if (busy || aiMissing || draft.trim() === '' || tooLong) return;
    const text = draft;
    draft = '';
    stick = true;
    void flow.send(text);
  }

  function pickStarter(text: string) {
    stick = true;
    void flow.send(text);
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit();
    }
  }

  function onScroll() {
    if (!scroller) return;
    stick = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48;
  }

  // Follow new text and new messages, unless the reader scrolled up.
  $effect(() => {
    void s.messages.length;
    void s.pendingText;
    void s.toolLabel;
    void s.error;
    void tick().then(() => {
      if (stick && scroller) scroller.scrollTop = scroller.scrollHeight;
    });
  });

  function tryAgain() {
    const q = flow.takeLastQuestion();
    if (q) draft = q;
  }
</script>

<div class="thread">
  <div class="log" bind:this={scroller} onscroll={onScroll} role="log" aria-live="polite">
    {#if aiMissing}
      <section class="ai-missing" aria-labelledby="ai-missing-title">
        <h2 id="ai-missing-title">{COPY.aiMissingTitle}</h2>
        <p>{COPY.aiMissingText}</p>
        <a class="settings-link" href="#/settings">{COPY.aiMissingLink}</a>
      </section>
    {/if}

    {#if empty && !aiMissing}
      <section class="empty">
        <h2>{COPY.emptyTitle}</h2>
        <p class="muted">{COPY.emptyText}</p>
        <div class="starters">
          {#each COPY.starters as starter (starter)}
            <button
              class="chip"
              type="button"
              disabled={busy || aiMissing}
              onclick={() => pickStarter(starter)}>{starter}</button
            >
          {/each}
        </div>
      </section>
    {/if}

    {#each s.messages as message (message.id)}
      <MessageBubble role={message.role} content={message.content} />
    {/each}

    {#if s.pendingQuestion !== null}
      <MessageBubble role="user" content={s.pendingQuestion} />
      {#if s.toolLabel}
        <p class="tool-line" role="status">{s.toolLabel}</p>
      {/if}
      {#if s.pendingText !== ''}
        <MessageBubble role="assistant" content={s.pendingText} pending />
      {:else if !s.toolLabel}
        <p class="typing" role="status" aria-label={COPY.typing}>{COPY.typing}</p>
      {/if}
    {/if}

    {#if s.error}
      <div class="error" role="alert">
        <p>{s.error}</p>
        <div class="error-actions">
          {#if s.lastQuestion}
            <Button variant="secondary" onclick={tryAgain}>{COPY.retry}</Button>
          {/if}
          <Button variant="ghost" onclick={() => flow.dismissError()}>OK</Button>
        </div>
      </div>
    {/if}
  </div>

  <form
    class="composer"
    onsubmit={(e) => {
      e.preventDefault();
      submit();
    }}
  >
    <label class="sr-only" for="chat-input">{COPY.inputLabel}</label>
    <textarea
      id="chat-input"
      rows="2"
      bind:value={draft}
      onkeydown={onKeydown}
      disabled={busy || aiMissing}
      placeholder={COPY.inputPlaceholder}
      aria-describedby="chat-hint"
    ></textarea>
    <p id="chat-hint" class="hint" class:warn={tooLong}>
      {tooLong ? COPY.tooLong : COPY.inputHint}
    </p>
    <div class="composer-actions">
      {#if busy}
        <Button variant="secondary" onclick={() => flow.stop()}>{COPY.stop}</Button>
      {:else}
        <Button type="submit" disabled={aiMissing || draft.trim() === '' || tooLong}
          >{COPY.send}</Button
        >
      {/if}
    </div>
  </form>
</div>

<style>
  .thread {
    display: flex;
    flex-direction: column;
    min-height: 60vh;
    height: calc(100vh - 16rem);
    min-height: 22rem;
  }
  .log {
    flex: 1;
    overflow-y: auto;
    padding: var(--space-2);
    background: var(--color-surface);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-card);
  }
  .muted {
    color: var(--color-text-secondary);
  }
  .ai-missing,
  .empty,
  .error {
    max-width: 44rem;
    margin: var(--space-3) auto;
    padding: var(--space-4);
    border-radius: var(--radius-md);
    background: var(--color-bg, #f5f5f5);
  }
  .ai-missing h2,
  .empty h2 {
    margin: 0 0 var(--space-2);
    font-size: var(--font-size-base);
  }
  .ai-missing p,
  .empty p {
    margin: 0 0 var(--space-2);
  }
  .settings-link {
    font-weight: 600;
  }
  .starters {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }
  .chip {
    border: 1px solid var(--color-border, #ccc);
    border-radius: 999px;
    background: var(--color-surface);
    padding: var(--space-2) var(--space-3);
    font-size: var(--font-size-sm);
    cursor: pointer;
  }
  .chip:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .tool-line,
  .typing {
    font-size: var(--font-size-sm);
    color: var(--color-text-secondary);
    font-style: italic;
    margin: 0 0 var(--space-3) var(--space-2);
  }
  .error {
    border-left: 4px solid var(--color-danger, #c0392b);
  }
  .error p {
    margin: 0 0 var(--space-2);
  }
  .error-actions {
    display: flex;
    gap: var(--space-2);
  }
  .composer {
    margin-top: var(--space-3);
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
    align-items: flex-end;
  }
  .composer textarea {
    flex: 1 1 16rem;
    resize: vertical;
    min-height: 3rem;
    font: inherit;
    padding: var(--space-2) var(--space-3);
    border-radius: var(--radius-sm);
    border: 1px solid var(--color-border, #ccc);
  }
  .hint {
    flex-basis: 100%;
    margin: 0;
    font-size: var(--font-size-sm);
    color: var(--color-text-secondary);
  }
  .hint.warn {
    color: var(--color-danger, #c0392b);
  }
  .composer-actions {
    display: flex;
    gap: var(--space-2);
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
  }
</style>
