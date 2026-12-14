<script lang="ts">
  import { onMount } from 'svelte';
  import { syncStore } from '$lib/stores/sync.svelte';
  import { sampleStore } from '$lib/stores/sample.svelte';
  import { getLastSyncedAt, getRejectedChanges, syncNow, type RejectedChange } from '$lib/storage/sync';
  import { getHealth } from '$lib/storage/http-sync';
  import Card from '../ui/Card.svelte';
  import Button from '../ui/Button.svelte';
  import { SERVER_COPY, fill } from './copy';

  const OFFLINE_TEXT = SERVER_COPY.offline;

  type Reach = 'checking' | 'up' | 'down';
  let reach = $state<Reach>('checking');
  let working = $state(false);
  let message = $state('');
  let lastSynced = $state<string | null>(null);
  let conflicts = $state<Array<{ entity: string; id: string }>>([]);
  let dropped = $state<Array<{ entity: string; id: string; reason: string }>>([]);
  let rejected = $state<Array<RejectedChange & { retries: number }>>([]);

  /** Distinct server reasons, in the order they first appear. Plain text, shown to the user. */
  const rejectedReasons = $derived([...new Set(rejected.map((r) => r.reason))].join('; '));

  async function refreshRejected() {
    rejected = await getRejectedChanges();
  }

  async function checkServer() {
    try {
      await getHealth();
      reach = 'up';
    } catch {
      reach = 'down';
    }
  }

  onMount(() => {
    void getLastSyncedAt().then((value) => (lastSynced = value));
    void syncStore.refreshPending();
    void refreshRejected();
    void checkServer();
  });

  async function handleSync() {
    if (sampleStore.active) {
      message = SERVER_COPY.sampleFirst;
      return;
    }
    working = true;
    message = '';
    conflicts = [];
    dropped = [];
    syncStore.setStatus('syncing');
    try {
      const result = await syncNow((c) => (conflicts = [...conflicts, { entity: c.entity, id: c.id }]));
      if (result.outcome === 'offline') {
        reach = 'down';
        syncStore.setStatus('offline', OFFLINE_TEXT);
        message = OFFLINE_TEXT;
      } else if (result.outcome === 'sample') {
        message = SERVER_COPY.sampleFirst;
        syncStore.setStatus('idle');
      } else {
        reach = 'up';
        dropped = result.dropped;
        lastSynced = await getLastSyncedAt();
        syncStore.setLastSyncedAt(lastSynced ?? new Date().toISOString());
        syncStore.setStatus('idle');
        message = fill(SERVER_COPY.syncDone, { pulled: result.pulled, pushed: result.pushed });
      }
    } catch (e) {
      const text = e instanceof Error ? e.message : SERVER_COPY.syncFailed;
      message = text;
      syncStore.setStatus('error', text);
    } finally {
      await syncStore.refreshPending();
      await refreshRejected();
      working = false;
    }
  }
</script>

<Card>
  <h2>{SERVER_COPY.server}</h2>
  <p class="muted">{SERVER_COPY.intro}</p>

  <dl class="details">
    <dt>{SERVER_COPY.server}</dt>
    <dd>
      {#if reach === 'checking'}
        {SERVER_COPY.checking}
      {:else if reach === 'up'}
        <span class="good">{SERVER_COPY.connected}</span>
      {:else}
        <span class="warn">{SERVER_COPY.notReachable}</span>
      {/if}
    </dd>
    <dt>{SERVER_COPY.lastSynced}</dt>
    <dd>{lastSynced ? new Date(lastSynced).toLocaleString() : SERVER_COPY.never}</dd>
    <dt>{SERVER_COPY.notSentYet}</dt>
    <dd>{syncStore.pendingCount} {syncStore.pendingCount === 1 ? SERVER_COPY.changeWord : SERVER_COPY.changesWord}</dd>
  </dl>

  {#if sampleStore.active}
    <p class="note">{SERVER_COPY.samplePaused}</p>
  {/if}

  <div class="actions">
    <Button onclick={() => void handleSync()} disabled={working || sampleStore.active}>{SERVER_COPY.syncNow}</Button>
    <Button variant="secondary" onclick={() => void checkServer()} disabled={working}>{SERVER_COPY.checkServer}</Button>
  </div>

  {#if message}<p class="message" role="status">{message}</p>{/if}
  {#each conflicts as conflict (conflict.entity + conflict.id)}
    <p class="conflict" role="alert">
      {fill(SERVER_COPY.changedElsewhere, { entity: conflict.entity, id: conflict.id.slice(0, 8) })}
    </p>
  {/each}
  {#if rejected.length > 0}
    <p class="warn" role="alert">
      {fill(SERVER_COPY.notSaved, { count: rejected.length, reasons: rejectedReasons })}
    </p>
    <div class="actions">
      <Button variant="secondary" onclick={() => void handleSync()} disabled={working || sampleStore.active}>{SERVER_COPY.retry}</Button>
    </div>
  {/if}
  {#each dropped as item (item.entity + item.id)}
    <p class="warn" role="alert">
      {fill(SERVER_COPY.dropped, { entity: item.entity, reason: item.reason })}
    </p>
  {/each}
</Card>

<style>
  h2 {
    font-size: var(--font-size-base);
    margin: 0 0 var(--space-2);
  }
  .muted {
    color: var(--color-text-secondary);
  }
  .details {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: var(--space-2) var(--space-4);
    margin: 0 0 var(--space-4);
  }
  .details dt {
    color: var(--color-text-secondary);
  }
  .details dd {
    margin: 0;
  }
  .good {
    color: var(--color-positive);
  }
  .warn,
  .conflict {
    color: var(--color-warning);
  }
  .note {
    color: var(--color-warning);
    font-size: var(--font-size-sm);
  }
  .message {
    margin-top: var(--space-3);
  }
  .actions {
    display: flex;
    gap: var(--space-2);
  }
</style>
