<!-- File: src/lib/components/ui/tabs.svelte
 * Purpose: Pill-style tabs primitive with bindable value, scoped content snippet and arrow-key navigation.
 * Backlinks: job/worker detail views, settings
 -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  let {
    value = $bindable(''),
    items,
    children,
  }: {
    value?: string;
    items: Array<{ value: string; label: string }>;
    children?: Snippet<[string]>;
  } = $props();

  function select(index: number) {
    const next = items[(index + items.length) % items.length];
    if (next) value = next.value;
  }
  function onkeydown(event: KeyboardEvent, index: number) {
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      select(index + 1);
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      select(index - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      select(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      select(items.length - 1);
    }
  }
</script>
<div>
  <div class="mb-3 inline-flex flex-wrap gap-1 rounded-control border border-foreground/10 bg-foreground/[0.05] p-1" role="tablist">
    {#each items as item, index (item.value)}
      <button
        type="button"
        role="tab"
        aria-selected={value === item.value}
        tabindex={value === item.value ? 0 : -1}
        class={value === item.value
          ? 'transition-ui rounded-control bg-foreground/10 px-3 py-1.5 text-sm font-medium text-foreground shadow-[inset_0_1px_0_var(--glass-highlight)] motion-reduce:transition-none'
          : 'transition-ui rounded-control px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground motion-reduce:transition-none'}
        onclick={() => (value = item.value)}
        onkeydown={(event) => onkeydown(event, index)}
      >
        {item.label}
      </button>
    {/each}
  </div>
  {@render children?.(value)}
</div>
