<script lang="ts">
  import { renderChatText } from './render';
  import { COPY } from './copy';

  let {
    role,
    content,
    pending = false
  }: { role: 'user' | 'assistant'; content: string; pending?: boolean } = $props();

  // Assistant text is plain text only. renderChatText makes text nodes, never HTML.
  const blocks = $derived(role === 'assistant' ? renderChatText(content) : []);
</script>

<article class="bubble {role}" class:pending aria-label={role === 'user' ? COPY.you : COPY.helper}>
  <span class="who">{role === 'user' ? COPY.you : COPY.helper}</span>
  {#if role === 'user'}
    <p class="text">{content}</p>
  {:else}
    <div class="text">
      {#each blocks as block, bi (bi)}
        {#if block.kind === 'paragraph'}
          <p>
            {#each block.lines as line, li (li)}
              {#each line as piece, pi (pi)}{#if piece.kind === 'bold'}<strong>{piece.text}</strong
                  >{:else}{piece.text}{/if}{/each}{#if li < block.lines.length - 1}<br />{/if}
            {/each}
          </p>
        {:else}
          <ul class:ordered={block.ordered}>
            {#each block.items as item, ii (ii)}
              <li>
                {#each item as piece, pi (pi)}{#if piece.kind === 'bold'}<strong
                      >{piece.text}</strong
                    >{:else}{piece.text}{/if}{/each}
              </li>
            {/each}
          </ul>
        {/if}
      {/each}
    </div>
  {/if}
</article>

<style>
  .bubble {
    max-width: 44rem;
    padding: var(--space-3) var(--space-4);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-card);
    background: var(--color-surface);
    margin-bottom: var(--space-3);
  }
  .bubble.user {
    margin-left: auto;
    background: var(--color-primary-soft, var(--color-surface));
  }
  .bubble.pending {
    opacity: 0.9;
  }
  .who {
    display: block;
    font-size: var(--font-size-sm);
    font-weight: 600;
    color: var(--color-text-secondary);
    margin-bottom: var(--space-1);
  }
  /* Your own message is plain text. Keep the Shift+Enter line breaks (no HTML is used here). */
  .bubble.user .text {
    white-space: pre-wrap;
  }
  .text p {
    margin: 0 0 var(--space-2);
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .text p:last-child {
    margin-bottom: 0;
  }
  .text ul {
    margin: 0 0 var(--space-2);
    padding-left: var(--space-5);
  }
</style>
