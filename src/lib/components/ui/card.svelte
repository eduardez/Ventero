<!-- File: src/lib/components/ui/card.svelte
 * Purpose: Flat card surface primitive using the shared surface-card token contract.
 * Backlinks: dashboard pages, dialogs, panels
 -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  let { class: className = '', children }: { class?: string; children?: Snippet } = $props();
</script>
<div class={'surface-card ' + className}>
  {@render children?.()}
</div>
