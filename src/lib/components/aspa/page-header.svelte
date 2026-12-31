<!-- File: src/lib/components/aspa/page-header.svelte
 * Purpose: Page title/description header with optional action snippet.
 * Backlinks: all dashboard pages
 * Last: 2025-12-30 -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  let { title, description = '', actions }: { title: string; description?: string; actions?: Snippet } = $props();
</script>
<div class="mb-6 flex flex-wrap items-start justify-between gap-4">
  <div>
    <h1 class="text-2xl font-semibold tracking-tight">{title}</h1>
    {#if description}<p class="mt-1 text-sm text-muted-foreground">{description}</p>{/if}
  </div>
  {#if actions}<div class="flex items-center gap-2">{@render actions()}</div>{/if}
</div>
