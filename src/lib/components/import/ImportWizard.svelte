<script lang="ts">
  import { importStore } from '$lib/stores/import.svelte';
  import { accountsStore } from '$lib/stores/accounts.svelte';
  import { budgetStore } from '$lib/stores/budget.svelte';
  import { countRows, newestApprovedDate } from './review';
  import {
    accountBlockReason,
    isUsableChoice,
    readLastAccount,
    startAccount,
    usableAccounts,
    writeLastAccount,
  } from './account';
  import { COPY, ACCOUNT_TYPE_LABELS } from './copy';
  import { aiUsedLine } from './tokens';
  import { friendlyWarnings } from './warnings';
  import { formatSize, isPdf } from './files';
  import Button from '../ui/Button.svelte';
  import Card from '../ui/Card.svelte';
  import ReviewTable from './ReviewTable.svelte';

  const NEW = '__new__';
  const flow = importStore.flow;
  const s = $derived(importStore.s);

  let fileInput: HTMLInputElement | undefined = $state();
  let dragging = $state(false);
  let newName = $state('');
  let newType = $state('chequing');
  let householdName = $state('Household');
  let householdType = $state('chequing');

  const accounts = $derived(usableAccounts(accountsStore.accounts));
  const accountName = (id: string | null) => accounts.find((a) => a.id === id)?.name ?? null;
  const approved = $derived(countRows(s.rows).approved);
  const targetName = $derived(accountName(s.defaultAccountId) ?? COPY.pickAccountFirst);
  // Every import goes into one account. After a restore, the saved account may be gone: then the user picks again.
  const batchAccountOk = $derived(isUsableChoice(s.defaultAccountId, accounts));
  const needsBatchAccount = $derived(s.batchId !== null && (s.stage === 'parsed' || s.stage === 'review') && !batchAccountOk);
  // Why "Read my statements" is off. Null when it can go.
  const readBlock = $derived(accountBlockReason(s.defaultAccountId, accounts, s.newAccount !== null));
  const selectValue = $derived(s.newAccount ? NEW : batchAccountOk ? (s.defaultAccountId ?? '') : '');
  const hasPdf = $derived(s.files.some((f) => isPdf(f.name)));
  // Input tokens used so far against the per-batch cap. Kept on the review screen too, after the sort ends.
  const aiCapText = $derived(s.aiCap > 0 ? aiUsedLine(Math.max(s.aiUsed, s.progress?.tokens_used ?? 0), s.aiCap) : '');
  const progressPct = $derived(
    s.progress && s.progress.total > 0 ? Math.min(100, Math.round((s.progress.done / s.progress.total) * 100)) : 0,
  );

  function onPick(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    flow.addFiles(Array.from(input.files ?? []));
    input.value = '';
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    dragging = false;
    flow.addFiles(Array.from(e.dataTransfer?.files ?? []));
  }

  // Step 1 starts with a sensible account: the only one, or the one used last time. Otherwise the user must choose.
  $effect(() => {
    if (s.stage !== 'idle' || s.newAccount) return;
    const next = startAccount(accounts, s.defaultAccountId, readLastAccount(typeof localStorage !== 'undefined' ? localStorage : null));
    if (next !== s.defaultAccountId) flow.setDefaultAccount(next);
  });

  function chooseAccount(value: string) {
    if (value === NEW) {
      flow.setNewAccount({ name: newName, type: newType });
      return;
    }
    flow.setDefaultAccount(value || null);
    if (value) writeLastAccount(typeof localStorage !== 'undefined' ? localStorage : null, value);
  }

  /** The mini form shown when no account exists yet: creates it, pushes it, selects it. */
  async function createHousehold() {
    const created = await flow.createAccountNow({ name: householdName, type: householdType });
    if (created && s.defaultAccountId) writeLastAccount(typeof localStorage !== 'undefined' ? localStorage : null, s.defaultAccountId);
  }

  /** After a restore whose account was deleted: the user picks the one account for this batch. */
  async function pickBatchAccount(value: string) {
    if (!value) return;
    await flow.chooseBatchAccount(value);
    if (s.defaultAccountId) writeLastAccount(typeof localStorage !== 'undefined' ? localStorage : null, s.defaultAccountId);
  }

  function changeNewAccount() {
    flow.setNewAccount({ name: newName, type: newType });
  }

  function resultAccount(accountId: string | null): string {
    return accountName(accountId) ?? COPY.noAccountMatch;
  }

  function fileSkipReason(warnings: string[], rows: number): string {
    return friendlyWarnings(warnings)[0] ?? (rows === 0 ? COPY.noRowsFound : '');
  }

  /** "See my transactions": open the month of the newest imported row, so the rows show at once. */
  function openImportedMonth() {
    const newest = newestApprovedDate(s.rows);
    if (newest) budgetStore.setMonth(newest.slice(0, 7));
  }
</script>

<div class="wizard">
  {#if s.error}
    <div class="problem" role="alert">
      <p>{s.error}</p>
      <div class="actions">
        <Button onclick={() => void flow.retry()} disabled={s.busy}>{COPY.tryAgain}</Button>
        <Button variant="secondary" onclick={() => flow.dismissError()}>Back</Button>
        <Button variant="ghost" onclick={() => void flow.startOver()}>{COPY.startOver}</Button>
      </div>
    </div>
  {/if}

  {#if s.stage === 'idle' || s.stage === 'uploading'}
    <Card>
      <section aria-labelledby="step-add">
        <h2 id="step-add">{COPY.stepAddTitle}</h2>

        {#if !s.aiOn}
          <p class="notice" role="note">
            {COPY.aiOffBanner}
            <a href="#/settings">{COPY.aiOffLink}</a>
          </p>
        {/if}

        <div
          class="drop"
          class:drag={dragging}
          role="region"
          aria-label={COPY.stepAddTitle}
          ondragover={(e) => { e.preventDefault(); dragging = true; }}
          ondragleave={() => (dragging = false)}
          ondrop={onDrop}
        >
          <p>{COPY.dropHint}</p>
          <p class="muted">{COPY.fileTypes}</p>
          <Button variant="secondary" onclick={() => fileInput?.click()} disabled={s.busy}>{COPY.chooseFiles}</Button>
          <input
            bind:this={fileInput}
            class="sr-only"
            type="file"
            multiple
            accept=".csv,.ofx,.qfx,.pdf,text/csv,application/pdf"
            onchange={onPick}
            aria-label={COPY.chooseFiles}
          />
        </div>

        {#if s.fileError}
          <p class="error" role="alert">{s.fileError}</p>
        {/if}

        {#if s.files.length > 0}
          <ul class="files" aria-label="Chosen files">
            {#each s.files as file, i (file.name + file.size + i)}
              <li>
                <span class="fname">{file.name}</span>
                <span class="muted">{formatSize(file.size)}</span>
                {#if hasPdf && !s.aiOn && isPdf(file.name)}
                  <span class="warn">{COPY.pdfNeedsAi}</span>
                {/if}
                <button class="link" onclick={() => flow.removeFile(i)} disabled={s.busy} aria-label={`${COPY.removeFile} ${file.name}`}>{COPY.removeFile}</button>
              </li>
            {/each}
          </ul>
        {/if}

        {#if accounts.length === 0 && !s.newAccount}
          <div class="household" aria-labelledby="household-title">
            <h3 id="household-title">{COPY.householdTitle}</h3>
            <p class="muted">{COPY.householdHint}</p>
            <div class="field">
              <label for="household-name">{COPY.newAccountName}</label>
              <input id="household-name" type="text" maxlength="80" bind:value={householdName} />
            </div>
            <div class="field">
              <label for="household-type">{COPY.newAccountType}</label>
              <select id="household-type" bind:value={householdType}>
                {#each Object.entries(ACCOUNT_TYPE_LABELS) as [value, label] (value)}<option {value}>{label}</option>{/each}
              </select>
            </div>
            <Button onclick={() => void createHousehold()} disabled={s.busy}>
              {s.busy ? COPY.householdCreating : COPY.householdCreate}
            </Button>
          </div>
        {:else}
          <div class="field">
            <label for="import-account">{COPY.accountLabel}</label>
            <select
              id="import-account"
              value={selectValue}
              onchange={(e) => chooseAccount((e.currentTarget as HTMLSelectElement).value)}
              disabled={s.busy}
            >
              {#if !batchAccountOk && !s.newAccount}<option value="">{COPY.accountPlaceholder}</option>{/if}
              {#each accounts as a (a.id)}<option value={a.id}>{a.name}</option>{/each}
              <option value={NEW}>{COPY.accountNew}</option>
            </select>
          </div>
        {/if}

        {#if s.newAccount}
          <div class="new-account">
            <div class="field">
              <label for="new-account-name">{COPY.newAccountName}</label>
              <input id="new-account-name" type="text" maxlength="80" bind:value={newName} oninput={changeNewAccount} />
            </div>
            <div class="field">
              <label for="new-account-type">{COPY.newAccountType}</label>
              <select id="new-account-type" bind:value={newType} onchange={changeNewAccount}>
                {#each Object.entries(ACCOUNT_TYPE_LABELS) as [value, label] (value)}<option {value}>{label}</option>{/each}
              </select>
            </div>
          </div>
        {/if}

        {#if readBlock && s.stage === 'idle'}<p class="muted" role="note">{readBlock}</p>{/if}
        <div class="actions">
          <Button onclick={() => void flow.readStatements()} disabled={s.files.length === 0 || s.busy || readBlock !== null}>
            {s.stage === 'uploading' ? 'Reading...' : COPY.readStatements}
          </Button>
        </div>
      </section>
    </Card>
  {/if}

  {#if needsBatchAccount}
    <Card>
      <section aria-labelledby="step-batch-account">
        <h2 id="step-batch-account">{COPY.accountLabel}</h2>
        <p class="notice" role="note">{COPY.pickAccountBeforeSort}</p>
        <div class="field">
          <label for="batch-account">{COPY.accountLabel}</label>
          <select id="batch-account" value="" onchange={(e) => void pickBatchAccount((e.currentTarget as HTMLSelectElement).value)} disabled={s.busy}>
            <option value="">{COPY.accountPlaceholder}</option>
            {#each accounts as a (a.id)}<option value={a.id}>{a.name}</option>{/each}
          </select>
        </div>
      </section>
    </Card>
  {/if}

  {#if s.stage === 'parsed'}
    <Card>
      <section aria-labelledby="step-read">
        <h2 id="step-read">{COPY.stepReadTitle}</h2>
        <p class="muted">{COPY.stepReadSub}</p>
        <ul class="results">
          {#each s.results as f (f.name)}
            <li class:skipped={f.skipped}>
              <div class="res-head">
                <strong>{f.name}</strong>
                {#if f.skipped}
                  <span class="warn">{COPY.skippedFile}: {fileSkipReason(f.warnings, f.rows)}</span>
                {:else}
                  <span>{f.rows} {COPY.rowsFound}{f.duplicates > 0 ? `, ${f.duplicates} ${COPY.duplicatesInFile}` : ''}</span>
                {/if}
              </div>
              {#if !f.skipped}
                <div class="muted">
                  {COPY.period}: {f.period ? `${f.period.start} to ${f.period.end}` : COPY.noPeriod}.
                  {COPY.goesTo}: {resultAccount(f.account_guess.accountId)}.
                </div>
                {#if friendlyWarnings(f.warnings).length > 0}
                  <ul class="warnings">
                    {#each friendlyWarnings(f.warnings) as w (w)}<li>{w}</li>{/each}
                  </ul>
                {/if}
              {:else if friendlyWarnings(f.warnings).length > 1}
                <ul class="warnings">
                  {#each friendlyWarnings(f.warnings).slice(1) as w (w)}<li>{w}</li>{/each}
                </ul>
              {/if}
            </li>
          {/each}
        </ul>
        <p class="muted">{targetName} · {s.rowCount} {COPY.rowsFound}</p>
        <div class="actions">
          <Button onclick={() => void flow.sort()} disabled={s.busy || s.rowCount === 0 || needsBatchAccount}>{COPY.continueToSort}</Button>
          <Button variant="ghost" onclick={() => void flow.startOver()} disabled={s.busy}>{COPY.startOver}</Button>
        </div>
      </section>
    </Card>
  {/if}

  {#if s.stage === 'categorizing'}
    <Card>
      <section aria-labelledby="step-sort">
        <h2 id="step-sort">{COPY.stepSortTitle}</h2>
        <p class="muted">{COPY.stepSortSub}</p>
        {#if s.progress}
          <p>{s.progress.stage === 'rules' ? COPY.stageRules : COPY.stageAi}: {s.progress.done} / {s.progress.total}</p>
        {/if}
        <progress max="100" value={progressPct} aria-label={COPY.stepSortTitle}>{progressPct}%</progress>
        {#if aiCapText}<p class="muted">{aiCapText}</p>{/if}
        <div class="actions">
          <Button variant="secondary" onclick={() => void flow.cancelSort()}>
            {COPY.sortCancel}
          </Button>
        </div>
      </section>
    </Card>
  {/if}

  {#if s.stage === 'review'}
    {#if aiCapText}<p class="muted ai-used">{aiCapText}</p>{/if}
    {#if s.sortNotice}<p class="notice" role="status">{s.sortNotice}</p>{/if}
    {#if s.confirmOpen}
      <Card>
        <section aria-labelledby="step-confirm">
          <h2 id="step-confirm">{COPY.stepConfirmTitle}</h2>
          <p class="muted">{COPY.stepConfirmSub}</p>
          <p>{COPY.confirmCount(approved, targetName)}</p>
          <p class="muted">{COPY.confirmNothingNew}</p>
          <div class="actions">
            <Button onclick={() => void flow.commit()} disabled={approved === 0 || s.busy}>{COPY.addToBudget}</Button>
            <Button variant="secondary" onclick={() => flow.closeConfirm()}>Back</Button>
          </div>
        </section>
      </Card>
    {:else}
      <ReviewTable />
      {#if s.commitError}<p class="error" role="alert">{s.commitError}</p>{/if}
      <div class="actions footer">
        <Button onclick={() => flow.openConfirm()} disabled={s.busy || needsBatchAccount}>{COPY.addToBudget}</Button>
        <Button variant="ghost" onclick={() => void flow.startOver()} disabled={s.busy}>{COPY.startOver}</Button>
      </div>
      <p class="muted small">{COPY.unsaved}</p>
    {/if}
  {/if}

  {#if s.stage === 'committing'}
    <p class="muted" role="status">{COPY.addingToBudget}</p>
  {/if}

  {#if s.stage === 'done' && s.result}
    <Card>
      <section aria-labelledby="step-done">
        <h2 id="step-done">{COPY.stepDoneTitle}</h2>
        <ul class="counts">
          <li><strong>{s.result.committed}</strong> {COPY.doneAdded}</li>
          <li><strong>{s.skippedCount}</strong> {COPY.doneSkipped}</li>
          <li>{COPY.doneRulesLearned(s.result.created.rules)}</li>
          <li><strong>{s.accountsMade}</strong> {COPY.doneAccountsMade}</li>
        </ul>
        {#if s.syncNotice}<p class="notice">{s.syncNotice}</p>{/if}
        <div class="actions">
          <a class="btn btn-primary" href="#/transactions" onclick={openImportedMonth}>{COPY.seeTransactions}</a>
          <Button variant="secondary" onclick={() => flow.importMore()}>{COPY.importMore}</Button>
        </div>
      </section>
    </Card>
  {/if}
</div>

<style>
  .wizard {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }
  h2 {
    font-size: var(--font-size-lg);
    margin: 0 0 var(--space-2);
  }
  .drop {
    border: 2px dashed var(--color-border);
    border-radius: var(--radius-md);
    padding: var(--space-6);
    text-align: center;
    margin-bottom: var(--space-3);
  }
  .drop.drag {
    border-color: var(--color-primary);
    background: var(--color-surface-alt);
  }
  .drop p {
    margin: 0 0 var(--space-2);
  }
  .files {
    list-style: none;
    padding: 0;
    margin: 0 0 var(--space-3);
  }
  .files li {
    display: flex;
    gap: var(--space-3);
    align-items: center;
    padding: var(--space-1) 0;
    flex-wrap: wrap;
  }
  .fname {
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    margin-bottom: var(--space-3);
  }
  .field select,
  .field input {
    min-height: 36px;
    padding: var(--space-1) var(--space-2);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    background: var(--color-surface);
    color: var(--color-text);
    font: inherit;
    max-width: 360px;
  }
  .new-account {
    display: flex;
    gap: var(--space-3);
    flex-wrap: wrap;
  }
  .actions {
    display: flex;
    gap: var(--space-2);
    flex-wrap: wrap;
    align-items: center;
    margin-top: var(--space-3);
  }
  .footer {
    margin-top: var(--space-3);
  }
  .results {
    list-style: none;
    padding: 0;
    margin: 0 0 var(--space-3);
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }
  .res-head {
    display: flex;
    gap: var(--space-3);
    flex-wrap: wrap;
  }
  .warnings {
    margin: var(--space-1) 0 0;
    padding-left: var(--space-4);
    color: var(--color-warning);
    font-size: var(--font-size-sm);
  }
  .counts {
    list-style: none;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
    gap: var(--space-3);
    margin: 0 0 var(--space-3);
  }
  .counts strong {
    display: block;
    font-size: var(--font-size-xl);
  }
  .problem,
  .notice {
    background: var(--color-surface);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-card);
    padding: var(--space-3) var(--space-4);
    margin: 0;
  }
  .problem {
    border-left: 4px solid var(--color-negative);
  }
  .notice {
    border-left: 4px solid var(--color-info);
  }
  .muted {
    color: var(--color-text-secondary);
  }
  .small {
    font-size: var(--font-size-sm);
  }
  .warn {
    color: var(--color-warning);
    font-size: var(--font-size-sm);
  }
  .error {
    color: var(--color-negative);
  }
  progress {
    width: 100%;
    height: 12px;
  }
  button.link {
    background: none;
    border: none;
    color: var(--color-primary);
    cursor: pointer;
    font: inherit;
    min-height: 36px;
  }
  .btn {
    display: inline-flex;
    align-items: center;
    border-radius: var(--radius-sm);
    padding: var(--space-2) var(--space-4);
    min-height: 36px;
    text-decoration: none;
    font-weight: 500;
  }
  .btn-primary {
    background: var(--color-primary);
    color: var(--color-on-primary);
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
  }
</style>
