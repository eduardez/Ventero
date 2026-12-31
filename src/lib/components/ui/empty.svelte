<!-- File: src/lib/components/ui/empty.svelte
 * Purpose: Empty-state primitive with optional action snippet.
 * Backlinks: dashboard list pages
 * Last: 2025-12-30 -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  let {
    title = 'Nothing here yet',
    description = '',
    action,
    children,
  }: { title?: string; description?: string; action?: Snippet; children?: Snippet } = $props();
</script>
<div class="flex flex-col items-center justify-center rounded-lg border border-dashed p-10 text-center">
  <h3 class="text-base font-semibold">{title}</h3>
  {#if description}<p class="mt-1 max-w-md text-sm text-muted-foreground">{description}</p>{/if}
  {#if action}<div class="mt-4">{@render action()}</div>{/if}
  {#if children}{@render children()}{/if}
</div>
