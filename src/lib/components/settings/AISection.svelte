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
  import { AI_COPY, fill } from './copy';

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
    if (e instanceof NetworkError) return AI_COPY.serverUnreachable;
    if (e instanceof ApiError) return e.message;
    return AI_COPY.somethingWrong;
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
      show(AI_COPY.saved, false);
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
      show(fill(AI_COPY.connectionWorks, { model: result.model, ms: result.latency_ms }), false);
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
      show(AI_COPY.keyRemoved, false);
    } catch (e) {
      show(errorText(e), true);
    } finally {
      working = false;
    }
  }
</script>

<Card>
  <h2>AI</h2>
  <p class="muted">{AI_COPY.intro}</p>

  {#if config}
    <p class="status" class:on={config.configured && config.usable}>
      {#if config.configured && config.usable}
        {fill(AI_COPY.statusOn, { last4: config.key_last4 ?? '' })}
      {:else if config.configured}
        {AI_COPY.statusUnreadable}
      {:else}
        {AI_COPY.statusOff}
      {/if}
    </p>
  {/if}
  <Field label={AI_COPY.providerLabel}>
    <select bind:value={provider} disabled={working}>
      <option value="anthropic">Anthropic</option>
      <option value="openai_compatible">OpenAI-compatible</option>
    </select>
  </Field>
  {#if provider === 'openai_compatible'}
    <Field label={AI_COPY.baseUrlLabel} hint={AI_COPY.baseUrlHint}>
      <input type="url" bind:value={baseUrl} placeholder="https://openrouter.ai/api/v1" disabled={working} />
    </Field>
  {/if}
  <Field
    label={AI_COPY.modelLabel}
    hint={provider === 'anthropic' ? AI_COPY.modelHintAnthropic : AI_COPY.modelHintOther}
  >
    <input
      type="text"
      bind:value={model}
      placeholder={provider === 'anthropic' ? 'claude-haiku-5-5' : 'openai/gpt-4o-mini'}
      disabled={working}
    />
  </Field>
  <Field
    label={AI_COPY.keyLabel}
    hint={config?.configured && !config.usable ? AI_COPY.keyHintUnreadable : AI_COPY.keyHintDefault}
  >
    <input type="password" autocomplete="off" bind:value={apiKey} disabled={working} />
  </Field>
  <div class="actions">
    <Button onclick={() => void save()} disabled={working}>{AI_COPY.save}</Button>
    <Button variant="secondary" onclick={() => void test()} disabled={working || !config?.usable}>
      {AI_COPY.testConnection}
    </Button>
    <Button variant="ghost" onclick={() => void removeKey()} disabled={working || !config?.configured}>
      {AI_COPY.removeKey}
    </Button>
  </div>
  {#if message}
    <p class="message" class:error={messageIsError} role="status">{message}</p>
  {/if}
  <aside class="privacy">
    <p class="privacy-title"><strong>{AI_COPY.privacyTitle}</strong></p>
    <p>{AI_COPY.privacyTest}</p>
    <p>{AI_COPY.privacyChat}</p>
    <p>{AI_COPY.privacySummary}</p>
    <p>{AI_COPY.privacyKey}</p>
    <p>{AI_COPY.privacyNoKey}</p>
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
