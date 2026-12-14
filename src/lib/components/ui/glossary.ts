// Plain definitions for the money words in the app. Each one is 25 words or fewer and reads at grade 7 or below
// (checked by src/test/copy-readability.test.ts). Keys are the words as the app shows them.
export const GLOSSARY: Record<string, string> = {
  'Left to budget': 'Money you earned this month that you have not given a job in your budget yet.',
  Budgeted: 'The amount you planned to spend in one category this month.',
  Available: 'The money you can still spend in a category. Budget plus rollover, minus what you spent.',
  Rollover: 'Money you do not spend in a category stays there for next month.',
  'Set aside': 'Money kept for a rollover category. You cannot spend it this month.',
  Remaining: 'The money left after your spending and the money set aside. It is free to spend.',
  Funds: 'Categories where you save money for a bigger plan, like a trip or a car repair.',
  Cadence: 'How often a bill comes. For example, every month, every two weeks, or once a year.',
  Transfer: 'Money moved between your own accounts. It is not income and not spending.',
  Reimbursement: 'Money someone pays you back for something you paid first. It is not income.',
  Cleared: 'A payment that has gone through the bank.',
  Payee: 'The store or person a transaction was paid to or from.',
  'Net worth': 'What you own minus what you owe, for all your accounts together.',
  Assets: 'Things you own that have money value, like cash, savings and investments.',
  Liabilities: 'Money you owe, like a credit card balance or a loan.',
  APR: 'The yearly interest rate on a debt. A higher rate makes the debt cost more.',
  'Minimum payment': 'The smallest payment you must make on a debt each month.',
  'Category group': 'A set of categories that belong together, like Food or Home.',
  'Goal target': 'The amount of money you want to save for a goal.'
};

/** The terms that the app shows on its pages. Each one must be in GLOSSARY. */
export const PAGE_TERMS = {
  dashboard: ['Remaining', 'Set aside', 'Rollover', 'Funds', 'Available'],
  budget: ['Left to budget', 'Budgeted', 'Available', 'Cadence', 'Category group'],
  goals: ['APR', 'Minimum payment', 'Goal target'],
  netWorth: ['Net worth', 'Assets', 'Liabilities', 'APR', 'Minimum payment'],
  transactions: ['Transfer', 'Reimbursement', 'Payee', 'Cleared'],
  subscriptions: ['Cadence', 'Payee']
} as const;

/** Every glossary term, in order. */
export function glossaryTerms(): string[] {
  return Object.keys(GLOSSARY);
}
