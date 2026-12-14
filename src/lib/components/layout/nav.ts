/** Sidebar items, in order. Also used by Settings > Navigation. Icons live in Shell.svelte, so this file stays pure. */
export interface NavItem {
  href: string;
  label: string;
  group: 'Overview' | 'Plan' | 'Insights';
}

export const NAV_GROUP_ORDER = ['Overview', 'Plan', 'Insights'] as const;

export const NAV_ITEMS: NavItem[] = [
  { href: '#/', label: 'Dashboard', group: 'Overview' },
  { href: '#/transactions', label: 'Activity', group: 'Overview' },
  { href: '#/budget', label: 'Budget', group: 'Overview' },
  { href: '#/import', label: 'Import', group: 'Overview' },
  { href: '#/chat', label: 'Ask', group: 'Overview' },
  { href: '#/calendar', label: 'Calendar', group: 'Plan' },
  { href: '#/goals', label: 'Goals', group: 'Plan' },
  { href: '#/net-worth', label: 'Net Worth', group: 'Insights' },
  { href: '#/reports', label: 'Reports', group: 'Insights' },
  { href: '#/subscriptions', label: 'Subscriptions', group: 'Insights' }
];

/**
 * Sidebar groups with the hidden items removed. The store keeps only the hidden hrefs,
 * so an item added later (like Ask) shows by default. Empty groups are dropped.
 */
export function visibleNavGroups(hidden: readonly string[]): Array<{ name: string; items: NavItem[] }> {
  return NAV_GROUP_ORDER.map((name) => ({
    name,
    items: NAV_ITEMS.filter((i) => i.group === name && !hidden.includes(i.href))
  })).filter((g) => g.items.length > 0);
}
