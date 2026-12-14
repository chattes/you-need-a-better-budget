<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { importStore } from '$lib/stores/import.svelte';
  import ImportWizard from '$lib/components/import/ImportWizard.svelte';
  import { COPY } from '$lib/components/import/copy';
  import Button from '$lib/components/ui/Button.svelte';

  const flow = importStore.flow;
  const s = $derived(importStore.s);

  // Warn before leaving the page mid-import. The batch stays on the server, so nothing is lost for good.
  function onBeforeUnload(e: BeforeUnloadEvent) {
    if (!flow.hasUnfinishedWork) return;
    e.preventDefault();
    e.returnValue = '';
  }

  onMount(() => {
    void flow.refreshAi();
    void flow.checkResume();
    window.addEventListener('beforeunload', onBeforeUnload);
  });

  onDestroy(() => {
    window.removeEventListener('beforeunload', onBeforeUnload);
  });
</script>

<div class="import-page">
<header class="page-header">
  <h1>{COPY.pageTitle}</h1>
  <p class="muted">{COPY.pageIntro}</p>
</header>

{#if s.resumable && s.stage === 'idle'}
  <section class="resume" aria-labelledby="resume-title">
    <h2 id="resume-title">{COPY.resumeTitle}</h2>
    <p class="muted">{s.resumable.rowCount} rows.</p>
    <div class="actions">
      <Button onclick={() => void flow.continueResume()} disabled={s.busy}>{COPY.resumeContinue}</Button>
      <Button variant="secondary" onclick={() => void flow.startOver()} disabled={s.busy}>{COPY.resumeStartOver}</Button>
    </div>
  </section>
{/if}

<ImportWizard />
</div>

<style>
  .page-header {
    margin-bottom: var(--space-4);
  }
  .page-header h1 {
    margin: 0 0 var(--space-1);
  }
  .page-header p {
    margin: 0;
  }
  .muted {
    color: var(--color-text-secondary);
  }
  .resume {
    background: var(--color-surface);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-card);
    padding: var(--space-4);
    margin-bottom: var(--space-4);
    border-left: 4px solid var(--color-info);
  }
  .resume h2 {
    font-size: var(--font-size-lg);
    margin: 0 0 var(--space-1);
  }
  .actions {
    display: flex;
    gap: var(--space-2);
    flex-wrap: wrap;
  }
  /* On phones the floating "+" button sits over the bottom of the page. Leave room so the last rows scroll above it. */
  @media (max-width: 640px) {
    .import-page {
      padding-bottom: calc(96px + env(safe-area-inset-bottom, 0px));
    }
  }
</style>
