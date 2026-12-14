// No-AI summary for the dashboard (plan 10). Pure: it reads only SummaryFacts (shared/summary-facts.ts)
// and writes plain sentences for a 6th grader. It is shown when there is no AI key, while the AI
// text loads, and in sample mode. The wording is in PLAIN_COPY so the readability test can check it.
import { formatCents } from './money.ts';
import type { SummaryFacts } from './summary-facts.ts';

/** Sentence templates. {amount}, {name}, {count} and {percent} are filled in by plainSummary. */
export const PLAIN_COPY = {
  empty: 'Add your statements to see your summary.',
  income: 'This month you expect {amount} of income.',
  noIncome: 'You have no income this month yet.',
  spentMost: 'You spent {amount}, and {name} got the most.',
  spent: 'You spent {amount}.',
  overspentIncome: 'You spent {amount} more than your income.',
  leftToBudget: '{amount} is not budgeted yet.',
  overPlanned: 'You planned {amount} more than you earn.',
  noOverBudget: 'No category is over budget.',
  oneOverBudget: 'Over budget: {name}, by {amount}.',
  manyOverBudget: '{count} spots are over budget. The worst is {name}, by {amount}.',
  oneUnbudgeted: '{name} has {amount} spent with no budget set.',
  manyUnbudgeted: '{count} categories have money spent with no budget set. The biggest is {name}, at {amount}.',
  goal: 'Your goal {name} is {percent}% done.'
} as const;

function fill(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? ''));
}

/**
 * Up to six plain sentences about the month. Money is shown with the currency of the facts.
 * With no transactions at all, the answer is only the "add your statements" line.
 */
export function plainSummary(facts: SummaryFacts): string {
  if (!facts.hasData) return PLAIN_COPY.empty;
  const money = (cents: number) => formatCents(Math.abs(cents), facts.currency, 'en-CA');
  const sentences: string[] = [];

  sentences.push(
    facts.incomeCents > 0
      ? fill(PLAIN_COPY.income, { amount: money(facts.incomeCents) })
      : PLAIN_COPY.noIncome
  );

  if (facts.biggestSpending && facts.spentCents > 0) {
    sentences.push(
      fill(PLAIN_COPY.spentMost, {
        amount: money(facts.spentCents),
        name: facts.biggestSpending.name
      })
    );
  } else {
    sentences.push(fill(PLAIN_COPY.spent, { amount: money(facts.spentCents) }));
  }

  if (facts.incomeCents > 0 && facts.spentCents > facts.incomeCents) {
    sentences.push(
      fill(PLAIN_COPY.overspentIncome, { amount: money(facts.spentCents - facts.incomeCents) })
    );
  } else if (facts.overPlannedCents > 0) {
    sentences.push(fill(PLAIN_COPY.overPlanned, { amount: money(facts.overPlannedCents) }));
  } else {
    sentences.push(fill(PLAIN_COPY.leftToBudget, { amount: money(facts.leftCents) }));
  }

  const biggestOver = facts.overBudget[0];
  if (!biggestOver) {
    sentences.push(PLAIN_COPY.noOverBudget);
  } else if (facts.overBudgetCount === 1) {
    sentences.push(
      fill(PLAIN_COPY.oneOverBudget, { name: biggestOver.name, amount: money(biggestOver.overCents) })
    );
  } else {
    sentences.push(
      fill(PLAIN_COPY.manyOverBudget, {
        count: facts.overBudgetCount,
        name: biggestOver.name,
        amount: money(biggestOver.overCents)
      })
    );
  }

  // Spending with no budget set is said apart from over-budget spots. It is not an overspend.
  const biggestUnbudgeted = facts.unbudgeted[0];
  if (biggestUnbudgeted && facts.unbudgetedCount === 1) {
    sentences.push(
      fill(PLAIN_COPY.oneUnbudgeted, { name: biggestUnbudgeted.name, amount: money(biggestUnbudgeted.spentCents) })
    );
  } else if (biggestUnbudgeted) {
    sentences.push(
      fill(PLAIN_COPY.manyUnbudgeted, {
        count: facts.unbudgetedCount,
        name: biggestUnbudgeted.name,
        amount: money(biggestUnbudgeted.spentCents)
      })
    );
  }

  const goal = facts.goals[0];
  if (goal) {
    sentences.push(fill(PLAIN_COPY.goal, { name: goal.name, percent: goal.percent }));
  }

  return sentences.join(' ');
}
