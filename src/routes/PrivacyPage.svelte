<script lang="ts">
  import PublicLayout from '$lib/components/public/PublicLayout.svelte';
</script>

<svelte:head>
  <title>Privacy · You Need a Better Budget</title>
</svelte:head>

<PublicLayout>
  <article class="doc">
    <h1>Privacy</h1>
    <p class="updated">Last updated 2026-12-13</p>

    <h2>The short version</h2>
    <p>
      Your budget stays on your computer and on the server you run. There are no accounts, no sign-in,
      no analytics and no ads.
    </p>

    <h2>What stays in your browser</h2>
    <p>
      Your budget, accounts, transactions and settings are saved in your browser's local database
      (IndexedDB). Sample data, when you use it, is saved there too. It is never sent to a server.
    </p>

    <h2>Your server and budget file</h2>
    <p>
      The app syncs with a small server that you run on your own computer or network. The server keeps
      your budget in one file named <code>budget.db</code>. Only you can read that file. Nobody else runs
      or sees the server unless you let them reach it.
    </p>

    <h2>AI features</h2>
    <p>
      AI features are optional and stay off until you add your own key in Settings &gt; AI. The connection test
      sends one short test message. Chat sends your question, and small pieces of your budget numbers and payee
      names, to the AI company you picked. It sends them only for the question you asked. Statement import sends
      payee names. For PDF statements it sends the text of each page. Your key is saved on your server, scrambled
      (encrypted). Set APP_SECRET to keep the secret apart from your data file. You can delete the key at any time.
    </p>

    <h2>Hosting</h2>
    <p>
      If you use a hosting provider for the site files, that provider may keep standard server logs,
      such as IP addresses, under its own policy. The app adds no tracking to the pages.
    </p>

    <h2>Cookies</h2>
    <p>We set no tracking cookies. See the <a class="link" href="#/cookies">cookies page</a> for details.</p>

    <h2>Your choices</h2>
    <ul>
      <li>Export your transactions to CSV from Settings at any time.</li>
      <li>Clear local data in Settings &gt; Danger zone. This does not change the server copy.</li>
      <li>Delete the <code>budget.db</code> file on your server to remove the server copy.</li>
    </ul>

    <h2>Questions</h2>
    <p>
      Open an issue on
      <a class="link" href="https://github.com/chattes/you-need-a-better-budget/issues">GitHub</a>.
    </p>
  </article>
</PublicLayout>
