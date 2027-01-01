<!-- File: src/lib/components/ui/select.svelte
 * Purpose: Native select primitive with bindable value and typed options.
 * Backlinks: dashboard filters and forms
 -->
<script lang="ts">
  import { cn } from '$lib/utils';
  let {
    value = $bindable(''),
    label = '',
    options = [],
    class: className = '',
  }: {
    value?: string;
    label?: string;
    options: Array<{ value: string; label: string }>;
    class?: string;
  } = $props();
</script>
<label class="block space-y-1.5">
  {#if label}<span class="field-label">{label}</span>{/if}
  <select
    bind:value
    class={cn(
      'transition-ui flex h-8 w-full rounded-control border border-input bg-transparent px-3 py-1 text-sm focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 dark:bg-input/30 motion-reduce:transition-none',
      className
    )}
  >
    {#each options as option (option.value)}
      <option value={option.value}>{option.label}</option>
    {/each}
  </select>
</label>
