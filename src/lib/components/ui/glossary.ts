// Plain definitions for the money words in the app. Each one is 25 words or fewer and reads at grade 7 or below
// (checked by src/test/glossary.test.ts). Keys are the words as the app shows them.
// Money rules: Available includes carried money; Spent leaves out transfers, refunds and reimbursements;
// overspending does not carry over to next month (carry = max(0, previous Available), shared/budget.ts).
export const GLOSSARY: Record<string, string> = {
  'Left to budget': 'Your planned income minus the money you gave to categories this month. It is never below zero.',
  Budgeted: 'The amount you planned to spend in one category this month.',
  Available: 'Money left in a category this month. Add the budget and any money carried over. Then take away what you spent.',
  Rollover: 'Money you do not spend in a category moves to next month. Overspending does not carry over.',
  'Set aside': 'Unspent money from rollover categories. It is kept for next month, so it is not free to spend.',
  Remaining: 'The money left after your spending and the money set aside. It is free to spend.',
  Funds: 'The group named Funds. Put categories here to save money for a bigger plan, like a trip or a car repair.',
  Cadence: 'How often a bill comes. For example, every month, every two weeks, or once a year.',
  Transfer: 'Money moved between your own accounts. It is not income and not spending.',
  Reimbursement: 'Money someone pays you back. It is not income, and it does not lower what you spent.',
  Cleared: 'A payment that has gone through the bank.',
  Payee: 'The store or person a transaction was paid to or from.',
  'Net worth': 'What you own minus what you owe, for your open accounts together. Closed accounts are left out.',
  Assets: 'Things you own that have money value, like cash, savings and investments.',
  Liabilities: 'Money you owe, like a credit card balance or a loan.',
  APR: 'The yearly interest rate on a debt. A higher rate makes the debt cost more.',
  'Minimum payment': 'The smallest payment you must make on a debt each month.',
  'Category group': 'A set of categories that belong together, like Food or Home.',
  'Goal target': 'The amount of money you want to save for a goal.'
};

/** Every glossary term, in order. */
export function glossaryTerms(): string[] {
  return Object.keys(GLOSSARY);
}
