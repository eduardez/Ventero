<!-- File: src/lib/components/ui/input.svelte
 * Purpose: Form input primitive with bindable value and optional label.
 * Backlinks: jobs wizard, playground, settings, audit filters
 * Last: 2025-12-30 -->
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
  {#if label}<span class="text-xs font-medium text-muted-foreground">{label}</span>{/if}
  <input
    {type}
    {placeholder}
    {disabled}
    bind:value
    class={cn('flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50', className)}
  />
</label>
