<!-- File: src/lib/components/ui/select.svelte
 * Purpose: Native select primitive with bindable value and typed options.
 * Backlinks: dashboard filters and forms
 * Last: 2025-12-30 -->
<script lang="ts">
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
  {#if label}<span class="text-xs font-medium text-muted-foreground">{label}</span>{/if}
  <select
    bind:value
    class={'flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ' + className}
  >
    {#each options as option (option.value)}
      <option value={option.value}>{option.label}</option>
    {/each}
  </select>
</label>
