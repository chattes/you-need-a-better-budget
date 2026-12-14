// The first-run guide steps (plan 10). Pure: each step is done or open because of the data, not because of a click.
// The one thing the browser must remember is that the user dismissed the guide (setting first_run_done).

/** Setting name for "the user is done with the first-run guide". Local and on the server (allow-list). */
export const FIRST_RUN_SETTING = 'first_run_done';

export interface FirstRunInput {
  accountCount: number;
  transactionCount: number;
  /** An import batch id is saved in this tab and not finished yet. */
  unfinishedBatch: boolean;
  /** The user chose "I know my way around", or step 4 was used. */
  dismissed: boolean;
}

export type FirstRunStepId = 'account' | 'statements' | 'review' | 'summary';

export interface FirstRunStep {
  id: FirstRunStepId;
  done: boolean;
  /** Can be used now. Step 3 needs an import batch first. */
  enabled: boolean;
  /** The first step that is not done. */
  current: boolean;
}

/** The four steps, in order. Step 4 has no data that marks it done, so it stays open until the user uses it. */
export function firstRunSteps(input: FirstRunInput): FirstRunStep[] {
  const done = {
    account: input.accountCount > 0,
    statements: input.transactionCount > 0,
    review: input.transactionCount > 0,
    summary: false
  };
  const enabled = {
    account: true,
    statements: true,
    review: input.unfinishedBatch,
    summary: input.transactionCount > 0
  };
  const order: FirstRunStepId[] = ['account', 'statements', 'review', 'summary'];
  const currentId = order.find((id) => !done[id]);
  return order.map((id) => ({ id, done: done[id], enabled: enabled[id], current: id === currentId }));
}

/**
 * Is the guide dismissed? The local copy wins when it is set. When it is not, the server copy counts, and a
 * server "true" is saved locally too. A server that could not be read (undefined) counts as not dismissed.
 */
export function dismissedFrom(
  local: string | null,
  server: string | null | undefined
): { dismissed: boolean; saveLocally: boolean } {
  if (local !== null) return { dismissed: local === 'true', saveLocally: false };
  if (server === 'true') return { dismissed: true, saveLocally: true };
  return { dismissed: false, saveLocally: false };
}

/** The guide shows until the user dismisses it or uses step 4. */
export function firstRunVisible(input: Pick<FirstRunInput, 'dismissed'>): boolean {
  return !input.dismissed;
}

export function firstRunProgress(steps: FirstRunStep[]): { done: number; total: number } {
  return { done: steps.filter((s) => s.done).length, total: steps.length };
}
