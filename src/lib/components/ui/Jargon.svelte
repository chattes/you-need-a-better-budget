<script lang="ts">
  // A money word with a plain definition. Shows on hover, on keyboard focus, and on tap.
  // The definition is linked with aria-describedby, so screen readers read it too. No libraries.
  import type { Snippet } from 'svelte';
  import { GLOSSARY } from './glossary';

  let { term, children }: { term: string; children?: Snippet } = $props();

  let open = $state(false);
  const id = $derived(`jargon-${term.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`);
  const definition = $derived(GLOSSARY[term] ?? '');

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') open = false;
  }
</script>

<span class="jargon-wrap">
  <button
    type="button"
    class="jargon"
    aria-describedby={id}
    aria-expanded={open}
    onmouseenter={() => (open = true)}
    onmouseleave={() => (open = false)}
    onfocus={() => (open = true)}
    onblur={() => (open = false)}
    onclick={() => (open = !open)}
    onkeydown={onKeydown}
  >{#if children}{@render children()}{:else}{term}{/if}</button>
  <span id={id} role="tooltip" class="tip" class:show={open}>{definition}</span>
</span>

<style>
  .jargon-wrap {
    position: relative;
    display: inline-block;
  }
  .jargon {
    background: none;
    border: 0;
    padding: 0;
    margin: 0;
    font: inherit;
    color: inherit;
    text-decoration: underline dotted;
    text-underline-offset: 3px;
    cursor: help;
    outline-offset: 2px;
  }
  .tip {
    display: none;
    position: absolute;
    z-index: 20;
    left: 0;
    top: 100%;
    margin-top: 4px;
    width: max-content;
    max-width: min(280px, 80vw);
    padding: var(--space-2) var(--space-3);
    border-radius: var(--radius-sm);
    background: var(--color-text);
    color: var(--color-surface);
    font-size: var(--font-size-sm);
    font-weight: 400;
    line-height: 1.4;
    text-align: left;
    white-space: normal;
  }
  .tip.show {
    display: block;
  }
</style>
