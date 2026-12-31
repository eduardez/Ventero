<!-- File: src/lib/components/ui/status-pill.svelte
 * Purpose: Maps domain states to semantic badge tones.
 * Backlinks: jobs, workers, queues, audit pages
 * Last: 2025-12-30 -->
<script lang="ts">
  import Badge from './badge.svelte';
  let { state = '' }: { state?: string } = $props();
  const toneFor = (value: string): 'success' | 'warning' | 'danger' | 'info' | 'muted' => {
    if (['AVAILABLE', 'COMPLETED', 'APPROVED'].includes(value)) return 'success';
    if (['BUSY', 'RUNNING', 'STARTING', 'QUEUED', 'WAITING_FOR_RESOURCES', 'VALIDATING', 'PENDING_REVIEW'].includes(value)) return 'info';
    if (['PAUSED', 'DRAINING', 'CANCELLING', 'SUBMITTED', 'BLOCKED'].includes(value)) return 'warning';
    if (['FAILED', 'TIMED_OUT', 'REJECTED', 'QUARANTINED', 'OFFLINE', 'INTERRUPTED'].includes(value)) return 'danger';
    return 'muted';
  };
</script>
<Badge tone={toneFor(state)}>{state || '—'}</Badge>
