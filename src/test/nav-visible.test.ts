// Checks the sidebar list. Bug: Shell.svelte had its own list without "Ask", so Ask never showed.
import { describe, expect, it } from 'vitest';
import { NAV_ITEMS, visibleNavGroups } from '$lib/components/layout/nav';

const names = (groups: ReturnType<typeof visibleNavGroups>) =>
  groups.map((g) => [g.name, g.items.map((i) => i.label)]);

describe('visibleNavGroups', () => {
  it('shows Ask in Overview when nothing is hidden', () => {
    expect(names(visibleNavGroups([]))).toEqual([
      ['Overview', ['Dashboard', 'Activity', 'Budget', 'Import', 'Ask']],
      ['Plan', ['Calendar', 'Goals']],
      ['Insights', ['Net Worth', 'Reports', 'Subscriptions']]
    ]);
  });

  it('shows a new item by default when the stored hidden list is from before it existed', () => {
    // Old saved list only knows about Calendar. Ask is new, so it must still show.
    const oldStored = ['#/calendar'];
    const shown = visibleNavGroups(oldStored).flatMap((g) => g.items.map((i) => i.href));
    expect(shown).toContain('#/chat');
    expect(shown).not.toContain('#/calendar');
  });

  it('removes only the items the user hid', () => {
    const shown = visibleNavGroups(['#/chat', '#/goals']).flatMap((g) => g.items.map((i) => i.href));
    expect(shown).not.toContain('#/chat');
    expect(shown).not.toContain('#/goals');
    expect(shown).toContain('#/budget');
  });

  it('drops a group that has no visible items', () => {
    const plan = NAV_ITEMS.filter((i) => i.group === 'Plan').map((i) => i.href);
    expect(visibleNavGroups(plan).map((g) => g.name)).not.toContain('Plan');
  });
});
