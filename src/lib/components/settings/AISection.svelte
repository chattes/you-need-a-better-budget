<script lang="ts">
  import { onMount } from 'svelte';
  import Card from '../ui/Card.svelte';
  import Button from '../ui/Button.svelte';
  import Field from '../ui/Field.svelte';
  import {
    deleteLlmConfig,
    getLlmConfig,
    saveLlmConfig,
    testLlmConnection,
    type LlmConfig,
    type LlmProvider
  } from '$lib/api/llm';
  import { ApiError, NetworkError } from '$lib/storage/api';

  let config = $state<LlmConfig | null>(null);
  let provider = $state<LlmProvider>('anthropic');
  let baseUrl = $state('');
  let model = $state('');
  // The key is typed here once. It is cleared after save and never filled in from the server.
  let apiKey = $state('');
  let working = $state(false);
  let message = $state('');
  let messageIsError = $state(false);

  function errorText(e: unknown): string {
    if (e instanceof NetworkError) return 'Server not reachable. Check that the server is running.';
    if (e instanceof ApiError) return e.message;
    return 'Something went wrong. Try again.';
  }

  function show(text: string, isError: boolean) {
    message = text;
    messageIsError = isError;
  }

  function fillForm(saved: LlmConfig) {
    config = saved;
    provider = saved.provider ?? 'anthropic';
    baseUrl = saved.base_url ?? '';
    model = saved.model ?? '';
  }

  async function load() {
    try {
      fillForm(await getLlmConfig());
    } catch (e) {
      show(errorText(e), true);
    }
  }

  onMount(() => {
    void load();
  });

  async function save() {
    working = true;
    show('', false);
    try {
      const saved = await saveLlmConfig({
        provider,
        // Anthropic uses its default address. Only the OpenAI-compatible option takes a base URL.
        base_url: provider === 'anthropic' ? '' : baseUrl.trim(),
        model: model.trim(),
        api_key: apiKey.trim()
      });
      apiKey = '';
      fillForm(saved);
      show('Saved.', false);
    } catch (e) {
      show(errorText(e), true);
    } finally {
      working = false;
    }
  }

  async function test() {
    working = true;
    show('', false);
    try {
      const result = await testLlmConnection();
      show(`Connection works. ${result.model} answered in ${result.latency_ms} ms.`, false);
    } catch (e) {
      show(errorText(e), true);
    } finally {
      working = false;
    }
  }

  async function removeKey() {
    working = true;
    show('', false);
    try {
      await deleteLlmConfig();
      apiKey = '';
      await load();
      show('Key removed. AI features are off.', false);
    } catch (e) {
      show(errorText(e), true);
    } finally {
      working = false;
    }
  }
</script>

<Card>
  <h2>AI</h2>
  <p class="muted">AI features are optional. They stay off until you add a key.</p>

  {#if config}
    <p class="status" class:on={config.configured && config.usable}>
      {#if config.configured && config.usable}
        AI is on. Key saved, ends in ••••{config.key_last4}.
      {:else if config.configured}
        Your saved AI key cannot be read. The secret changed. Enter the key again.
      {:else}
        AI is off. No key saved.
      {/if}
    </p>
  {/if}

  <Field label="Provider">
    <select bind:value={provider} disabled={working}>
      <option value="anthropic">Anthropic</option>
      <option value="openai_compatible">OpenAI-compatible</option>
    </select>
  </Field>

  {#if provider === 'openai_compatible'}
    <Field
      label="Base URL"
      hint="Examples: https://openrouter.ai/api/v1 (OpenRouter), or http://localhost:11434/v1 (a model on this computer)."
    >
      <input type="url" bind:value={baseUrl} placeholder="https://openrouter.ai/api/v1" disabled={working} />
    </Field>
  {/if}

  <Field label="Model" hint={provider === 'anthropic' ? 'Example: claude-haiku-5-5' : 'Example: openai/gpt-4o-mini'}>
    <input
      type="text"
      bind:value={model}
      placeholder={provider === 'anthropic' ? 'claude-haiku-5-5' : 'openai/gpt-4o-mini'}
      disabled={working}
    />
  </Field>

  <Field
    label="API key"
    hint={config?.configured && !config.usable
      ? 'Enter key again. The saved key cannot be read.'
      : 'Paste it once. It is not shown again.'}
  >
    <input type="password" autocomplete="off" bind:value={apiKey} disabled={working} />
  </Field>

  <div class="actions">
    <Button onclick={() => void save()} disabled={working}>Save</Button>
    <Button variant="secondary" onclick={() => void test()} disabled={working || !config?.usable}>
      Test connection
    </Button>
    <Button variant="ghost" onclick={() => void removeKey()} disabled={working || !config?.configured}>
      Remove key
    </Button>
  </div>

  {#if message}
    <p class="message" class:error={messageIsError} role="status">{message}</p>
  {/if}

  <aside class="privacy">
    <p class="privacy-title"><strong>Your AI key</strong></p>
    <p>
      Test connection sends one short test message to the AI company you picked, and only when you press the button.
    </p>
    <p>
      Chat sends your question, and small pieces of your budget numbers and payee names, to that AI company. It sends
      them only for the question you asked. Statement import sends payee names. For PDF statements it sends the text
      of each page.
    </p>
    <p>
      Your key is saved on this computer, in your budget server's database, scrambled (encrypted). Set APP_SECRET
      to keep the secret apart from your data file. The app never shows your full key again. You can delete it at
      any time, and the AI features turn off.
    </p>
    <p>Without a key, the budget, CSV import, and rules still work. Nothing is sent to an AI company.</p>
  </aside>
</Card>

<style>
  h2 {
    font-size: var(--font-size-base);
    margin: 0 0 var(--space-2);
  }
  .muted {
    color: var(--color-text-secondary);
  }
  .status {
    color: var(--color-warning);
    font-weight: 600;
  }
  .status.on {
    color: var(--color-positive);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }
  .message {
    margin-top: var(--space-3);
  }
  .error {
    color: var(--color-warning);
  }
  .privacy {
    margin-top: var(--space-4);
    padding: var(--space-3);
    border-radius: var(--radius-sm);
    background: var(--color-bg);
    font-size: var(--font-size-sm);
  }
  .privacy p {
    margin: 0 0 var(--space-2);
  }
  .privacy p:last-child {
    margin-bottom: 0;
  }
</style>
