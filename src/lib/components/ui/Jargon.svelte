<script lang="ts">
  // A money word with a plain definition. Hover opens it. A click or tap opens it and keeps it open
  // (a second click closes it). Focus opens it, blur closes it. Escape and a press outside close it.
  // The definition is linked with aria-describedby, so screen readers read it too. No libraries.
  import type { Snippet } from 'svelte';
  import { GLOSSARY } from './glossary';
  import { CLOSED, nextJargon, type JargonEvent, type JargonState } from './jargon-state';

  let { term, children }: { term: string; children?: Snippet } = $props();

  let tip = $state<JargonState>(CLOSED);
  let wrap: HTMLSpanElement | undefined = $state();
  const open = $derived(tip.open);
  const id = $derived(`jargon-${term.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`);
  const definition = $derived(GLOSSARY[term] ?? '');

  function send(event: JargonEvent) {
    tip = nextJargon(tip, event);
  }

  function onWindowKeydown(e: KeyboardEvent) {
    if (open && e.key === 'Escape') send('escape');
  }

  // A press anywhere outside the term closes it (touch and mouse alike).
  function onWindowPointerdown(e: PointerEvent) {
    if (open && wrap && e.target instanceof Node && !wrap.contains(e.target)) send('outside');
  }
</script>

<svelte:window onkeydown={onWindowKeydown} onpointerdown={onWindowPointerdown} />

<span class="jargon-wrap" bind:this={wrap}>
  <button
    type="button"
    class="jargon"
    aria-describedby={id}
    onpointerenter={() => send('enter')}
    onpointerleave={() => send('leave')}
    onfocus={() => send('focus')}
    onblur={() => send('blur')}
    onclick={() => send('click')}
    onkeydown={(e) => {
      if (e.key === 'Escape') send('escape');
    }}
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
