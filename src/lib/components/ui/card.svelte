<!-- File: src/lib/components/ui/card.svelte
 * Purpose: Card surface primitive with muted border and foreground tokens.
 * Backlinks: dashboard pages, overview cards
 * Last: 2025-12-30 -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  let { class: className = '', children }: { class?: string; children?: Snippet } = $props();
</script>
<div class={'rounded-lg border bg-card text-card-foreground shadow-sm ' + className}>
  {@render children?.()}
</div>
