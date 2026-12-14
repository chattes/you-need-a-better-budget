<script lang="ts">
  import { importStore } from '$lib/stores/import.svelte';
  import { categoriesStore } from '$lib/stores/categories.svelte';
  import { formatCents } from '$lib/domain/money';
  import type { ImportRow } from '$lib/api/import-client';
  import { COPY } from './copy';
  import {
    countRows,
    decidedLabel,
    summaryCounts,
    FLAG_ORDER,
    flagsOf,
    isDuplicate,
    leftOutReason,
    leftOutRows,
    rowsForFilter,
    type ReviewFilter,
  } from './review';
  import Button from '../ui/Button.svelte';

  const SKIP = '__skip__';
  const NONE = '';
  const flow = importStore.flow;
  const s = $derived(importStore.s);

  const FLAG_TEXT: Record<string, { label: string; tip: string }> = {
    transfer: { label: COPY.flagTransfer, tip: COPY.flagTransferTip },
    credit_card_payment: { label: COPY.flagCardPayment, tip: COPY.flagCardPaymentTip },
    refund: { label: COPY.flagRefund, tip: COPY.flagRefundTip },
    subscription: { label: COPY.flagSubscription, tip: COPY.flagSubscriptionTip },
    income: { label: COPY.flagIncome, tip: COPY.flagIncomeTip },
  };

  const DECIDED_TEXT = { rule: COPY.decidedRule, ai: COPY.decidedAi, user: COPY.decidedUser, none: COPY.decidedNone };

  let payeeDrafts = $state<Record<string, string>>({});
  let busyRow = $state<string | null>(null);

  const counts = $derived(countRows(s.rows));
  const summary = $derived(summaryCounts(s.rows));
  const visible = $derived(rowsForFilter(s.rows, s.filter));
  const shownRows = $derived(visible.slice(0, s.shown));
  const duplicates = $derived(s.rows.filter((r) => isDuplicate(r)));
  const leftOut = $derived(leftOutRows(s.rows));
  const filterCount = $derived({
    needs: rowsForFilter(s.rows, 'needs').length,
    all: rowsForFilter(s.rows, 'all').length,
    flagged: rowsForFilter(s.rows, 'flagged').length,
  });

  const categoryGroups = $derived.by(() => {
    const groups = categoriesStore.groups;
    const cats = categoriesStore.categories.filter((c) => !c.is_archived);
    const byGroup = new Map<string, typeof cats>();
    const loose: typeof cats = [];
    for (const c of cats) {
      if (c.group_id && groups.some((g) => g.id === c.group_id)) {
        byGroup.set(c.group_id, [...(byGroup.get(c.group_id) ?? []), c]);
      } else {
        loose.push(c);
      }
    }
    return {
      grouped: groups.filter((g) => byGroup.has(g.id)).map((g) => ({ id: g.id, name: g.name, items: byGroup.get(g.id) ?? [] })),
      loose,
    };
  });

  function categoryValue(row: ImportRow): string {
    if (row.status === 'skipped') return SKIP;
    return row.proposal?.category_id ?? NONE;
  }

  async function chooseCategory(row: ImportRow, value: string) {
    busyRow = row.id;
    if (value === SKIP) {
      await flow.patchRow(row.id, { status: 'skipped' });
    } else {
      await flow.patchRow(row.id, { category_id: value === NONE ? null : value });
    }
    busyRow = null;
  }

  /** "Remember this" is its own save. The server keeps it with the row, so it counts at commit. */
  async function toggleRemember(row: ImportRow, checked: boolean) {
    busyRow = row.id;
    await flow.setRemember(row.id, checked);
    busyRow = null;
  }

  /** The box shows for a row the user gave a category to. It is kept on the server, so it survives a reload. */
  function canRemember(row: ImportRow): boolean {
    return row.decided_by === 'user' && !!row.proposal?.category_id;
  }

  /** Puts a left-out row back in as a normal pending row. The server keeps it that way on the next sort. */
  async function includeAnyway(row: ImportRow) {
    busyRow = row.id;
    await flow.patchRow(row.id, { status: 'pending' });
    busyRow = null;
  }

  async function setStatus(row: ImportRow, status: 'approved' | 'skipped') {
    busyRow = row.id;
    await flow.patchRow(row.id, { status });
    busyRow = null;
  }

  async function savePayee(row: ImportRow) {
    const draft = (payeeDrafts[row.id] ?? row.payee_clean).trim();
    if (!draft || draft === row.payee_clean) {
      payeeDrafts = withoutKey(payeeDrafts, row.id);
      return;
    }
    const ok = await flow.patchRow(row.id, { payee_clean: draft });
    if (ok) payeeDrafts = withoutKey(payeeDrafts, row.id);
  }

  function withoutKey<T>(obj: Record<string, T>, key: string): Record<string, T> {
    const next = { ...obj };
    delete next[key];
    return next;
  }

  function onPayeeKey(e: KeyboardEvent, row: ImportRow) {
    if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur();
    if (e.key === 'Escape') {
      payeeDrafts = withoutKey(payeeDrafts, row.id);
      (e.currentTarget as HTMLInputElement).value = row.payee_clean;
      (e.currentTarget as HTMLInputElement).blur();
    }
  }

  function setFilter(f: ReviewFilter) {
    flow.setFilter(f);
  }

  async function approveAll() {
    await flow.approveReady();
  }

  function flagsFor(row: ImportRow) {
    return FLAG_ORDER.filter((f) => flagsOf(row).includes(f));
  }
</script>

<section class="review" aria-labelledby="review-title">
  <h2 id="review-title">{COPY.stepReviewTitle}</h2>

  <div class="cards" role="list" aria-label="Summary">
    <div class="card" role="listitem"><strong>{summary.newRows}</strong> {COPY.summaryNew}</div>
    <div class="card" role="listitem"><strong>{summary.alreadyIn}</strong> {COPY.summaryAlready}</div>
    <div class="card" role="listitem"><strong>{summary.needLook}</strong> {COPY.summaryLook}</div>
    <div class="card" role="listitem"><strong>{summary.leftOut}</strong> {COPY.summaryLeftOut}</div>
    <div class="card" role="listitem"><strong>{summary.skipped}</strong> {COPY.summarySkipped}</div>
    {#if summary.transfers > 0}
      <div class="card" role="listitem"><strong>{summary.transfers}</strong> {COPY.summaryTransfers}</div>
    {/if}
  </div>

  {#if summary.leftOut > 0}
    <p class="left-out-note">{COPY.leftOutLine(summary.leftOut)}</p>
  {/if}

  <div class="approve-row">
    <Button onclick={() => void approveAll()} disabled={counts.ready === 0 || s.busy}>
      {counts.ready === 0 ? COPY.approveNone : COPY.approveAll(counts.ready)}
    </Button>
  </div>

  <div class="filters" role="tablist" aria-label="Show rows">
    {#each [['needs', COPY.filterLook, filterCount.needs], ['all', COPY.filterAll, filterCount.all], ['flagged', COPY.filterFlagged, filterCount.flagged]] as [key, label, n] (key)}
      <button
        role="tab"
        aria-selected={s.filter === key}
        class:on={s.filter === key}
        onclick={() => setFilter(key as ReviewFilter)}
      >{label} <span class="count">{n}</span></button>
    {/each}
  </div>

  {#if s.rowError}
    <p class="error" role="alert">{s.rowError}</p>
  {/if}

  {#if visible.length === 0}
    <p class="muted">{COPY.noRows}</p>
  {:else}
    <ul class="rows" aria-label="Rows to review">
      <li class="head" aria-hidden="true">
        <span>{COPY.colDate}</span><span>{COPY.colPayee}</span><span class="amt">{COPY.colAmount}</span><span>{COPY.colCategory}</span><span>{COPY.colDecided}</span><span>{COPY.colActions}</span>
      </li>
      {#each shownRows as row (row.id)}
        <li class="row" class:busy={busyRow === row.id} aria-busy={busyRow === row.id}>
          <span class="date">{row.date}</span>
          <span class="payee">
            <input
              type="text"
              aria-label={COPY.payeeLabel}
              maxlength="200"
              value={payeeDrafts[row.id] ?? row.payee_clean}
              oninput={(e) => (payeeDrafts = { ...payeeDrafts, [row.id]: (e.currentTarget as HTMLInputElement).value })}
              onblur={() => void savePayee(row)}
              onkeydown={(e) => onPayeeKey(e, row)}
            />
            {#if flagsFor(row).length > 0}
              <span class="flags">
                {#each flagsFor(row) as f (f)}
                  {@const text = FLAG_TEXT[f]}
                  {#if text}<span class="flag" title={text.tip}>{text.label}</span>{/if}
                {/each}
              </span>
            {/if}
          </span>
          <span class="amt" class:neg={row.amount_cents < 0}>{formatCents(row.amount_cents)}</span>
          <span class="cat">
            <label class="sr-only" for={`cat-${row.id}`}>{COPY.colCategory}</label>
            <select
              id={`cat-${row.id}`}
              value={categoryValue(row)}
              onchange={(e) => void chooseCategory(row, (e.currentTarget as HTMLSelectElement).value)}
            >
              <option value={NONE}>{COPY.noCategory}</option>
              {#each categoryGroups.grouped as g (g.id)}
                <optgroup label={g.name}>
                  {#each g.items as c (c.id)}<option value={c.id}>{c.name}</option>{/each}
                </optgroup>
              {/each}
              {#if categoryGroups.loose.length > 0}
                <optgroup label="Other">
                  {#each categoryGroups.loose as c (c.id)}<option value={c.id}>{c.name}</option>{/each}
                </optgroup>
              {/if}
              <option value={SKIP}>{COPY.skipThisOne}</option>
            </select>
            {#if canRemember(row)}
              <label class="remember" title={COPY.rememberHint}>
                <input
                  type="checkbox"
                  checked={row.proposal?.remember === true}
                  onchange={(e) => void toggleRemember(row, (e.currentTarget as HTMLInputElement).checked)}
                />
                {COPY.rememberThis}
              </label>
            {/if}
          </span>
          <span class="decided">{DECIDED_TEXT[decidedLabel(row)]}</span>
          <span class="actions">
            {#if row.status === 'pending'}
              <button class="link" onclick={() => void setStatus(row, 'approved')}>{COPY.rowApprove}</button>
              <button class="link" onclick={() => void setStatus(row, 'skipped')}>{COPY.rowSkip}</button>
            {:else}
              <span class="muted">{row.status === 'approved' ? COPY.rowApproved : COPY.rowSkipped}</span>
            {/if}
          </span>
        </li>
      {/each}
    </ul>
    {#if visible.length > s.shown}
      <div class="more"><Button variant="secondary" onclick={() => flow.showMore()}>{COPY.showMore}</Button></div>
    {/if}
  {/if}

  {#if leftOut.length > 0}
    <details class="left-out">
      <summary>{COPY.leftOutSummary(leftOut.length)}</summary>
      <p class="muted">{COPY.leftOutHint}</p>
      <ul>
        {#each leftOut as row (row.id)}
          <li class:busy={busyRow === row.id}>
            <span>{row.date}</span>
            <span>{row.payee_clean}</span>
            <span class="amt">{formatCents(row.amount_cents)}</span>
            <span class="muted">{leftOutReason(row) ?? COPY.leftOutReason}</span>
            <button class="link" disabled={busyRow === row.id} onclick={() => void includeAnyway(row)}>{COPY.leftOutInclude}</button>
          </li>
        {/each}
      </ul>
    </details>
  {/if}

  {#if duplicates.length > 0}
    <details class="dupes">
      <summary>{COPY.alreadyInBudget(duplicates.length)}</summary>
      <p class="muted">{COPY.alreadyInBudgetHint}</p>
      <ul>
        {#each duplicates as row (row.id)}
          <li><span>{row.date}</span> <span>{row.payee_clean}</span> <span class="amt">{formatCents(row.amount_cents)}</span></li>
        {/each}
      </ul>
    </details>
  {/if}
</section>

<style>
  .review h2 {
    font-size: var(--font-size-lg);
    margin: 0 0 var(--space-3);
  }
  .cards {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: var(--space-3);
    margin-bottom: var(--space-4);
  }
  .card {
    background: var(--color-surface);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-card);
    padding: var(--space-3) var(--space-4);
    font-size: var(--font-size-sm);
    color: var(--color-text-secondary);
  }
  .card strong {
    display: block;
    font-size: var(--font-size-xl);
    color: var(--color-text);
  }
  .approve-row {
    margin-bottom: var(--space-4);
  }
  .filters {
    display: flex;
    gap: var(--space-2);
    flex-wrap: wrap;
    margin-bottom: var(--space-3);
  }
  .filters button {
    border: 1px solid var(--color-border);
    background: var(--color-surface);
    border-radius: var(--radius-pill);
    padding: var(--space-1) var(--space-3);
    min-height: 36px;
    font-size: var(--font-size-sm);
  }
  .filters button.on {
    border-color: var(--color-primary);
    color: var(--color-primary);
    font-weight: 600;
  }
  .count {
    color: var(--color-text-secondary);
    margin-left: var(--space-1);
  }
  .rows {
    list-style: none;
    padding: 0;
    margin: 0;
    background: var(--color-surface);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-card);
  }
  .rows li {
    display: grid;
    grid-template-columns: 96px minmax(160px, 2fr) 110px minmax(180px, 1.5fr) 90px 130px;
    gap: var(--space-2);
    align-items: center;
    padding: var(--space-2) var(--space-3);
    border-top: 1px solid var(--color-border);
  }
  .rows li.head {
    font-size: var(--font-size-sm);
    font-weight: 600;
    color: var(--color-text-secondary);
    border-top: none;
  }
  .rows li.busy {
    opacity: 0.6;
  }
  .amt {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .neg {
    color: var(--color-negative);
  }
  .payee {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    min-width: 0;
  }
  .payee input,
  .cat select {
    width: 100%;
    min-height: 36px;
    padding: var(--space-1) var(--space-2);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    background: var(--color-surface);
    color: var(--color-text);
    font: inherit;
  }
  .flags {
    display: flex;
    gap: var(--space-1);
    flex-wrap: wrap;
  }
  .flag {
    font-size: 12px;
    border-radius: var(--radius-pill);
    padding: 1px 8px;
    background: var(--color-surface-alt);
    color: var(--color-info);
  }
  .remember {
    font-size: var(--font-size-sm);
    display: flex;
    gap: var(--space-1);
    align-items: center;
  }
  .decided {
    font-size: var(--font-size-sm);
    color: var(--color-text-secondary);
  }
  .actions {
    display: flex;
    gap: var(--space-2);
  }
  button.link {
    background: none;
    border: none;
    color: var(--color-primary);
    padding: var(--space-2);
    min-height: 36px;
    font: inherit;
    cursor: pointer;
  }
  .more {
    margin-top: var(--space-3);
  }
  .dupes {
    margin-top: var(--space-4);
    background: var(--color-surface);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-card);
    padding: var(--space-3) var(--space-4);
  }
  .dupes summary {
    cursor: pointer;
    font-weight: 600;
  }
  .dupes ul {
    padding-left: var(--space-4);
    font-size: var(--font-size-sm);
  }
  .left-out-note {
    font-size: var(--font-size-sm);
    color: var(--color-text-secondary);
    margin: 0 0 var(--space-3);
  }
  .left-out {
    margin-top: var(--space-4);
    background: var(--color-surface);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-card);
    padding: var(--space-3) var(--space-4);
  }
  .left-out summary {
    cursor: pointer;
    font-weight: 600;
  }
  .left-out ul {
    padding-left: var(--space-4);
    font-size: var(--font-size-sm);
  }
  .left-out li {
    display: flex;
    gap: var(--space-3);
    flex-wrap: wrap;
    align-items: center;
    padding: var(--space-1) 0;
  }
  .muted {
    color: var(--color-text-secondary);
  }
  .error {
    color: var(--color-negative);
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
  }

  @media (max-width: 640px) {
    .rows li {
      grid-template-columns: 1fr auto;
      gap: var(--space-1) var(--space-3);
      padding: var(--space-3);
    }
    .rows li.head {
      display: none;
    }
    .rows .date {
      order: 0;
      color: var(--color-text-secondary);
      font-size: var(--font-size-sm);
    }
    .rows .payee {
      grid-column: 1 / -1;
      order: 1;
    }
    .rows .amt {
      order: 2;
      text-align: left;
      font-weight: 600;
    }
    .rows .decided {
      order: 3;
      justify-self: end;
    }
    .rows .cat {
      grid-column: 1 / -1;
      order: 4;
    }
    .rows .actions {
      grid-column: 1 / -1;
      order: 5;
    }
  }
</style>
