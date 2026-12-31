<!-- File: src/lib/components/ui/tabs.svelte
 * Purpose: Tabs primitive with bindable value and scoped content snippet.
 * Backlinks: job/worker detail views, settings
 * Last: 2025-12-30 -->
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
</script>
<div>
  <div class="mb-3 flex flex-wrap gap-1 border-b" role="tablist">
    {#each items as item (item.value)}
      <button
        type="button"
        role="tab"
        aria-selected={value === item.value}
        class={value === item.value
          ? 'border-b-2 border-primary px-3 py-2 text-sm font-medium text-foreground'
          : 'px-3 py-2 text-sm text-muted-foreground hover:text-foreground'}
        onclick={() => (value = item.value)}
      >
        {item.label}
      </button>
    {/each}
  </div>
  {@render children?.(value)}
</div>
