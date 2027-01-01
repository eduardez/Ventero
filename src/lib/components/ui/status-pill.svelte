<!-- File: src/lib/components/ui/status-pill.svelte
 * Purpose: Maps domain states to semantic tones rendered as dot mark + text.
 * Backlinks: jobs, workers, queues, overview, audit pages
 -->
<script lang="ts">
  let { state = '' }: { state?: string } = $props();
  const toneFor = (value: string): 'success' | 'warning' | 'danger' | 'info' | 'muted' => {
    if (['AVAILABLE', 'COMPLETED', 'APPROVED', 'ONLINE'].includes(value)) return 'success';
    if (['BUSY', 'RUNNING', 'STARTING', 'QUEUED', 'WAITING_FOR_RESOURCES', 'VALIDATING', 'PENDING_REVIEW'].includes(value)) return 'info';
    if (['PAUSED', 'DRAINING', 'CANCELLING', 'SUBMITTED', 'BLOCKED', 'PENDING_APPROVAL'].includes(value)) return 'warning';
    if (['FAILED', 'TIMED_OUT', 'REJECTED', 'QUARANTINED', 'OFFLINE', 'INTERRUPTED'].includes(value)) return 'danger';
    return 'muted';
  };
  const tones: Record<string, string> = {
    success: 'text-success',
    warning: 'text-warning-foreground',
    danger: 'text-destructive',
    info: 'text-primary',
    muted: 'text-muted-foreground',
  };
</script>

<span class={'inline-flex items-center gap-1.5 text-xs font-medium ' + (tones[toneFor(state)] ?? tones.muted)}>
  <span class="status-mark"></span>
  {state || '—'}
</span>
