<script lang="ts">
  // The first-run guide on the Dashboard: four steps, each done or open because of the data.
  // Replaces the old OnboardingCard. Hidden once the user dismisses it or uses step 4.
  import { onMount } from 'svelte';
  import { accountsStore } from '$lib/stores/accounts.svelte';
  import { transactionsStore } from '$lib/stores/transactions.svelte';
  import { sampleStore } from '$lib/stores/sample.svelte';
  import { SESSION_KEY } from '$lib/stores/import-flow';
  import { getSetting, setSetting } from '$lib/storage/indexeddb';
  import { apiJson } from '$lib/storage/api';
  import { syncNow } from '$lib/storage/sync';
  import type { AccountType } from '$lib/domain/types';
  import Button from '../ui/Button.svelte';
  import Card from '../ui/Card.svelte';
  import Field from '../ui/Field.svelte';
  import { FIRST_RUN_COPY } from './copy';
  import { dismissedFrom, FIRST_RUN_SETTING, firstRunProgress, firstRunSteps, firstRunVisible } from './first-run';
  import { fill } from '../settings/copy';

  const ACCOUNT_TYPES: Array<{ value: AccountType; label: string }> = [
    { value: 'chequing', label: 'Chequing' },
    { value: 'savings', label: 'Savings' },
    { value: 'cash', label: 'Cash' },
    { value: 'credit_card', label: 'Credit card' }
  ];

  let dismissed = $state(true);
  let loaded = $state(false);
  let unfinishedBatch = $state(false);
  let accountName = $state('Our family');
  let accountType = $state<AccountType>('chequing');
  let saving = $state(false);
  let error = $state('');

  const steps = $derived(
    firstRunSteps({
      accountCount: accountsStore.accounts.length,
      transactionCount: transactionsStore.transactions.length,
      unfinishedBatch,
      dismissed
    })
  );
  const progress = $derived(firstRunProgress(steps));
  const visible = $derived(loaded && firstRunVisible({ dismissed }) && !sampleStore.active);

  function stepOf(id: string) {
    return steps.find((s) => s.id === id);
  }

  /** The server's copy of the dismissal. Undefined when the server cannot be reached. */
  async function readServerDismissed(): Promise<string | null | undefined> {
    try {
      const row = await apiJson<{ value: string | null }>(`/settings/${FIRST_RUN_SETTING}`);
      return row.value;
    } catch {
      return undefined;
    }
  }

  onMount(() => {
    void (async () => {
      const local = await getSetting(FIRST_RUN_SETTING);
      // A new browser or cleared storage has no local copy: ask the server, so a dismissed guide stays dismissed.
      const server = local === null ? await readServerDismissed() : undefined;
      const result = dismissedFrom(local, server);
      dismissed = result.dismissed;
      if (result.saveLocally) await setSetting(FIRST_RUN_SETTING, 'true');
      unfinishedBatch = Boolean(sessionStorage.getItem(SESSION_KEY));
      loaded = true;
    })();
  });

  async function createAccount() {
    saving = true;
    error = '';
    try {
      await accountsStore.add({ name: accountName.trim() || 'Our family', type: accountType, balance: 0 });
      // The server only takes accounts it already has, so push the new account now.
      const sync = await syncNow();
      if (sync.outcome !== 'synced') error = FIRST_RUN_COPY.step1Failed;
    } catch {
      error = FIRST_RUN_COPY.step1Failed;
    } finally {
      saving = false;
    }
  }

  /** Saves the choice here and on the server. A failed server save is fine: the local setting still counts. */
  async function finish() {
    dismissed = true;
    await setSetting(FIRST_RUN_SETTING, 'true');
    try {
      await apiJson(`/settings/${FIRST_RUN_SETTING}`, { method: 'PUT', body: JSON.stringify({ value: 'true' }) });
    } catch {
      // Offline or server down: the local setting is enough for now.
    }
  }

  function showSummary() {
    document.getElementById('summary-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    void finish();
  }
</script>

{#if visible}
  <Card>
    <div class="head">
      <h2>{FIRST_RUN_COPY.heading}</h2>
      <span class="progress" aria-label={fill(FIRST_RUN_COPY.progress, { done: progress.done, total: progress.total })}>
        {#each steps as s (s.id)}
          <span class="dot" class:done={s.done} class:current={s.current} aria-hidden="true"></span>
        {/each}
      </span>
    </div>
    <p class="intro">{FIRST_RUN_COPY.intro}</p>

    <ol class="steps">
      <li class="step" class:done={stepOf('account')?.done} class:current={stepOf('account')?.current}>
        <h3>
          <span class="mark" aria-hidden="true">{stepOf('account')?.done ? '✓' : '1'}</span>
          {FIRST_RUN_COPY.step1Title}
        </h3>
        {#if stepOf('account')?.done}
          <p class="muted">{FIRST_RUN_COPY.step1Done}</p>
        {:else}
          <p class="muted">{FIRST_RUN_COPY.step1Text}</p>
          <form class="inline" onsubmit={(e) => { e.preventDefault(); void createAccount(); }}>
            <Field label={FIRST_RUN_COPY.step1Name}>
              <input type="text" bind:value={accountName} maxlength="60" disabled={saving} />
            </Field>
            <Field label={FIRST_RUN_COPY.step1Type}>
              <select bind:value={accountType} disabled={saving}>
                {#each ACCOUNT_TYPES as t (t.value)}
                  <option value={t.value}>{t.label}</option>
                {/each}
              </select>
            </Field>
            <Button type="submit" disabled={saving}>{FIRST_RUN_COPY.step1Save}</Button>
          </form>
        {/if}
        {#if error}<p class="warn" role="alert">{error}</p>{/if}
      </li>

      <li class="step" class:done={stepOf('statements')?.done} class:current={stepOf('statements')?.current}>
        <h3>
          <span class="mark" aria-hidden="true">{stepOf('statements')?.done ? '✓' : '2'}</span>
          {FIRST_RUN_COPY.step2Title}
        </h3>
        {#if !stepOf('statements')?.done}
          <p class="muted">{FIRST_RUN_COPY.step2Text}</p>
          <a class="big-button" href="#/import">{FIRST_RUN_COPY.step2Button}</a>
        {/if}
      </li>

      <li class="step" class:done={stepOf('review')?.done} class:current={stepOf('review')?.current}>
        <h3>
          <span class="mark" aria-hidden="true">{stepOf('review')?.done ? '✓' : '3'}</span>
          {unfinishedBatch && !stepOf('review')?.done ? FIRST_RUN_COPY.step3Continue : FIRST_RUN_COPY.step3Title}
        </h3>
        {#if !stepOf('review')?.done}
          <p class="muted">{FIRST_RUN_COPY.step3Text}</p>
          {#if stepOf('review')?.enabled}
            <a class="big-button" href="#/import">{FIRST_RUN_COPY.step3Button}</a>
          {:else}
            <p class="muted">{FIRST_RUN_COPY.step3Locked}</p>
          {/if}
        {/if}
      </li>

      <li class="step" class:current={stepOf('summary')?.current}>
        <h3>
          <span class="mark" aria-hidden="true">4</span>
          {FIRST_RUN_COPY.step4Title}
        </h3>
        <p class="muted">{FIRST_RUN_COPY.step4Text}</p>
        {#if stepOf('summary')?.enabled}
          <Button onclick={showSummary}>{FIRST_RUN_COPY.step4Button}</Button>
        {/if}
      </li>
    </ol>

    <div class="sample">
      <Button variant="secondary" onclick={() => void sampleStore.load()}>{FIRST_RUN_COPY.sample}</Button>
      <span class="muted">{FIRST_RUN_COPY.sampleHint}</span>
    </div>
    <button class="link" onclick={() => void finish()}>{FIRST_RUN_COPY.dismiss}</button>
  </Card>
{/if}

<style>
  .head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-2);
  }
  h2 {
    font-size: var(--font-size-base);
    margin: 0;
  }
  h3 {
    font-size: var(--font-size-base);
    margin: 0 0 var(--space-1);
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }
  .progress {
    display: inline-flex;
    gap: 6px;
  }
  .dot {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    border: 1px solid var(--color-border);
  }
  .dot.done {
    background: var(--color-positive);
    border-color: var(--color-positive);
  }
  .dot.current {
    border-color: var(--color-primary);
  }
  .intro,
  .muted {
    color: var(--color-text-secondary);
    font-size: var(--font-size-sm);
  }
  .steps {
    list-style: none;
    margin: var(--space-3) 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }
  .step {
    padding-left: var(--space-2);
    border-left: 3px solid var(--color-border);
  }
  .step.current {
    border-left-color: var(--color-primary);
  }
  .step.done h3 {
    color: var(--color-text-secondary);
  }
  .mark {
    width: 1.5rem;
    height: 1.5rem;
    border-radius: 50%;
    border: 1px solid var(--color-border);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 0.8rem;
    flex: none;
  }
  .step.done .mark {
    background: var(--color-positive);
    border-color: var(--color-positive);
    color: #fff;
  }
  .inline {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: var(--space-2);
    margin-top: var(--space-2);
  }
  .big-button {
    display: inline-block;
    margin-top: var(--space-2);
    padding: var(--space-3) var(--space-4);
    min-height: 44px;
    border-radius: var(--radius-sm);
    background: var(--color-primary);
    color: #fff;
    text-decoration: none;
    font-weight: 600;
  }
  .sample {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-3);
    margin-bottom: var(--space-2);
  }
  .warn {
    color: var(--color-warning);
    font-size: var(--font-size-sm);
  }
  .link {
    background: none;
    border: none;
    color: var(--color-text-secondary);
    cursor: pointer;
    padding: 0;
    font: inherit;
    font-size: var(--font-size-sm);
    text-decoration: underline;
  }
  @media (max-width: 600px) {
    .big-button {
      display: block;
      text-align: center;
    }
  }
</style>
