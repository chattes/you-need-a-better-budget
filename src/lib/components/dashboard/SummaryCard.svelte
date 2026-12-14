<script lang="ts">
  // "What is happening with my money". Shows the AI text when there is some, else the no-AI summary.
  // Asks for a new AI text by itself when the Dashboard opens (rule in summary-flow.ts), and on Refresh.
  import { onDestroy, onMount } from 'svelte';
  import { summaryStore } from '$lib/stores/summary.svelte';
  import { aiTextOnShow } from '$lib/stores/summary-flow';
  import { localDate } from '$lib/api/chat-client';
  import { plainSummary } from '$lib/domain/plain-summary';
  import type { SummaryFacts } from '$lib/domain/summary-facts';
  import { renderChatText } from '$lib/components/chat/render';
  import { SUMMARY_COPY } from './copy';
  import { fill } from '../settings/copy';
  import Card from '../ui/Card.svelte';
  import Button from '../ui/Button.svelte';

  /** `sample`: sample data is on, so nothing goes to the AI. `current`: the shown month is this month. */
  let { facts, sample = false, current = true }: { facts: SummaryFacts; sample?: boolean; current?: boolean } =
    $props();

  const s = $derived(summaryStore.state);
  const useAi = $derived(!sample && current);
  const aiText = $derived(useAi ? aiTextOnShow(s) : null);
  const quickText = $derived(plainSummary(facts));
  const blocks = $derived(aiText ? renderChatText(aiText) : []);
  const badge = $derived(
    aiText !== null
      ? SUMMARY_COPY.badgeAi
      : s.aiConfigured && !sample
        ? SUMMARY_COPY.badgeLoading
        : SUMMARY_COPY.badgeQuick
  );
  const busy = $derived(s.status === 'loading' || s.status === 'streaming');
  const canRefresh = $derived(useAi && s.aiConfigured && !busy);

  function updatedText(iso: string): string {
    const date = new Date(iso).toLocaleDateString('en-CA', { year: 'numeric', month: 'short', day: 'numeric' });
    return fill(SUMMARY_COPY.updated, { date });
  }

  onMount(() => {
    if (sample) return;
    void (async () => {
      await summaryStore.load(localDate());
      await summaryStore.autoRefreshIfDue(localDate(), sample);
    })();
  });

  onDestroy(() => summaryStore.stop());

  function refreshNow() {
    void summaryStore.refresh(localDate());
  }
</script>

<Card>
  <div class="head">
    <h2>{SUMMARY_COPY.title}</h2>
    <span class="badge" class:ai={aiText !== null}>{badge}</span>
  </div>

  {#if aiText !== null}
    <div class="text" aria-live="polite">
      {#each blocks as block, i (i)}
        {#if block.kind === 'paragraph'}
          <p>
            {#each block.lines as line, li (li)}{#if li > 0}<br />{/if}{#each line as piece, pi (pi)}{#if piece.kind === 'bold'}<strong>{piece.text}</strong>{:else}{piece.text}{/if}{/each}{/each}
          </p>
        {:else}
          <ul>
            {#each block.items as item, ii (ii)}
              <li>{#each item as piece, pi (pi)}{#if piece.kind === 'bold'}<strong>{piece.text}</strong>{:else}{piece.text}{/if}{/each}</li>
            {/each}
          </ul>
        {/if}
      {/each}
    </div>
  {:else}
    <p class="text" aria-live="polite">{quickText}</p>
  {/if}

  {#if aiText !== null && s.createdAt}
    <p class="muted">{updatedText(s.createdAt)}</p>
  {/if}
  {#if aiText !== null && s.stale}
    <p class="stale">{SUMMARY_COPY.stale}</p>
  {/if}
  {#if busy}
    <p class="muted" role="status">{SUMMARY_COPY.refreshing}</p>
  {/if}
  {#if s.message}
    <p class="calm" role="status">{s.message}</p>
  {/if}
  {#if sample}
    <p class="muted">{SUMMARY_COPY.sampleNote}</p>
  {:else if !current}
    <p class="muted">{SUMMARY_COPY.otherMonth}</p>
  {:else if !s.aiConfigured}
    <p class="muted">
      {SUMMARY_COPY.noKey} <a href="#/settings">{SUMMARY_COPY.openSettings}</a>
    </p>
  {/if}

  <div class="actions">
    <Button variant="secondary" onclick={refreshNow} disabled={!canRefresh}>{SUMMARY_COPY.refresh}</Button>
  </div>
</Card>

<style>
  .head {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    flex-wrap: wrap;
    gap: var(--space-2);
  }
  h2 {
    font-size: var(--font-size-base);
    margin: 0;
  }
  .badge {
    font-size: var(--font-size-sm);
    color: var(--color-text-secondary);
  }
  .badge.ai {
    color: var(--color-primary);
  }
  .text {
    margin: var(--space-3) 0;
    line-height: 1.5;
  }
  .text p {
    margin: 0 0 var(--space-2);
  }
  .text ul {
    margin: 0 0 var(--space-2);
    padding-left: var(--space-4);
  }
  .muted {
    color: var(--color-text-secondary);
    font-size: var(--font-size-sm);
    margin: 0 0 var(--space-2);
  }
  .stale {
    color: var(--color-warning);
    font-size: var(--font-size-sm);
    margin: 0 0 var(--space-2);
  }
  .calm {
    color: var(--color-warning);
    font-size: var(--font-size-sm);
    margin: 0 0 var(--space-2);
  }
  .actions {
    margin-top: var(--space-2);
  }
  a {
    color: var(--color-primary);
  }
</style>
