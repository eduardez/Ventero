<!-- File: src/lib/components/ui/input.svelte
 * Purpose: Form input primitive with bindable value and optional label.
 * Backlinks: jobs wizard, playground, settings, audit filters
 -->
<script lang="ts">
  import { cn } from '$lib/utils';
  let {
    value = $bindable(''),
    label = '',
    placeholder = '',
    type = 'text',
    class: className = '',
    disabled = false,
  }: {
    value?: string;
    label?: string;
    placeholder?: string;
    type?: 'text' | 'number' | 'password' | 'search' | 'url';
    class?: string;
    disabled?: boolean;
  } = $props();
</script>
<label class="block space-y-1.5">
  {#if label}<span class="field-label">{label}</span>{/if}
  <input
    {type}
    {placeholder}
    {disabled}
    bind:value
    class={cn(
      'transition-ui flex h-8 w-full rounded-control border border-input bg-transparent px-3 py-1 text-sm placeholder:text-muted-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 disabled:opacity-50 dark:bg-input/30 motion-reduce:transition-none',
      className
    )}
  />
</label>
