<!-- File: src/lib/components/ui/stat.svelte
 * Purpose: Compact metric card for dashboards.
 * Backlinks: overview, queues, workers pages
 * Last: 2025-12-30 -->
<script lang="ts">
  let { label, value, hint = '' }: { label: string; value: string | number; hint?: string } = $props();
</script>
<div class="rounded-lg border bg-card p-4">
  <div class="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</div>
  <div class="mt-1 text-2xl font-semibold tabular-nums">{value}</div>
  {#if hint}<div class="mt-1 text-xs text-muted-foreground">{hint}</div>{/if}
</div>
