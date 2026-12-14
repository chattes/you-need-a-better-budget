<script lang="ts">
  import Router, { location as route } from 'svelte-spa-router';
  import wrap from 'svelte-spa-router/wrap';
  import Shell from '$lib/components/layout/Shell.svelte';
  import Toast from '$lib/components/ui/Toast.svelte';
  import DashboardPage from './routes/DashboardPage.svelte';
  import BudgetPage from './routes/BudgetPage.svelte';
  import TransactionsPage from './routes/TransactionsPage.svelte';
  import GoalsPage from './routes/GoalsPage.svelte';
  import CalendarPage from './routes/CalendarPage.svelte';
  import SettingsPage from './routes/SettingsPage.svelte';
  import AccountRegisterPage from './routes/AccountRegisterPage.svelte';
  import SubscriptionsPage from './routes/SubscriptionsPage.svelte';
  import PrivacyPage from './routes/PrivacyPage.svelte';
  import CookiesPage from './routes/CookiesPage.svelte';
  import { onMount } from 'svelte';
  import { getDb, takeResetNotice } from '$lib/storage/indexeddb';
  import { sampleStore } from '$lib/stores/sample.svelte';
  import { showToast } from '$lib/components/ui/Toast.svelte';

  // No sign-in: the app opens straight to the Dashboard.
  onMount(() => {
    // One-time notice after the v1 → v2 local reset (docs/plan.md v2 rebuild).
    void getDb().then(async (db) => {
      if (takeResetNotice()) {
        showToast('YNBB was updated. Local data was reset.');
      }
      // Test mode: ?demo=1 loads the sample budget, but only into an empty browser.
      const demo = new URLSearchParams(window.location.search).get('demo') === '1';
      if (demo && (await db.count('accounts')) === 0 && (await db.count('transactions')) === 0) {
        await sampleStore.load();
        showToast('Sample data loaded (test mode).');
      } else {
        await sampleStore.refresh();
      }
    });
  });

  // Public pages use PublicLayout and skip the app shell.
  const publicRoutes = {
    '/privacy': PrivacyPage,
    '/cookies': CookiesPage
  };
  const publicPaths = ['/privacy', '/cookies'];
  const isPublic = $derived(publicPaths.includes($route));

  const routes = {
    '/': DashboardPage,
    '/budget': BudgetPage,
    '/transactions': TransactionsPage,
    '/calendar': CalendarPage,
    '/goals': GoalsPage,
    '/accounts/:id': AccountRegisterPage,
    '/subscriptions': SubscriptionsPage,
    // Lazy-loaded: the chat needs no code until someone opens it.
    '/chat': wrap({ asyncComponent: () => import('./routes/ChatPage.svelte') }),
    // Lazy-loaded: the import wizard is only needed on this page.
    '/import': wrap({ asyncComponent: () => import('./routes/ImportPage.svelte') }),
    // Lazy-loaded: keeps Chart.js out of the initial bundle.
    '/reports': wrap({ asyncComponent: () => import('./routes/ReportsPage.svelte') }),
    '/net-worth': wrap({ asyncComponent: () => import('./routes/NetWorthPage.svelte') }),
    '/settings': SettingsPage,
    '*': DashboardPage
  };
</script>

{#if isPublic}
  <Router routes={publicRoutes} />
  <Toast />
{:else}
  <Shell>
    <Router {routes} />
  </Shell>
{/if}
