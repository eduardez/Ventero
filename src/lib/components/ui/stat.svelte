<!-- File: src/lib/components/ui/stat.svelte
 * Purpose: Metric card for dashboards — label, tabular value, optional hint.
 * Backlinks: overview, queues pages
 -->
<script lang="ts">
  let {
    label,
    value,
    hint = '',
    tone = 'default',
  }: { label: string; value: string | number; hint?: string; tone?: 'default' | 'danger' | 'success' } = $props();
  const tones: Record<string, string> = {
    default: 'text-foreground',
    danger: 'text-destructive',
    success: 'text-success',
  };
</script>
<div class="surface-card p-4">
  <div class="metric">
    <div class="metric__label">{label}</div>
    <div class={'metric__value ' + (tones[tone] ?? tones.default)}>{value}</div>
    {#if hint}<div class="metric__hint">{hint}</div>{/if}
  </div>
</div>
