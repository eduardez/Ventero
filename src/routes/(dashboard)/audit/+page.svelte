<!-- File: src/routes/(dashboard)/audit/+page.svelte
 * Purpose: Audit log exploration with user/job/worker/type/severity/correlation filters and detail payload.
 * Backlinks: /api/v1/audit
 * Last: 2025-12-30 -->
<script lang="ts">
  import { createQuery } from '@tanstack/svelte-query';
  import { api, asArray } from '$lib/api';
  import PageHeader from '$lib/components/aspa/page-header.svelte';
  import Table from '$lib/components/ui/table.svelte';
  import Badge from '$lib/components/ui/badge.svelte';
  import Button from '$lib/components/ui/button.svelte';
  import Dialog from '$lib/components/ui/dialog.svelte';
  import Input from '$lib/components/ui/input.svelte';
  import Select from '$lib/components/ui/select.svelte';
  import Empty from '$lib/components/ui/empty.svelte';

  let search = $state('');
  let userId = $state('');
  let jobId = $state('');
  let workerId = $state('');
  let eventType = $state('');
  let severity = $state('all');
  let correlationId = $state('');
  let selected = $state<Record<string, any> | null>(null);

  const queryString = $derived.by(() => {
    const params = new URLSearchParams();
    if (search) params.set('q', search);
    if (userId) params.set('user_id', userId);
    if (jobId) params.set('job_id', jobId);
    if (workerId) params.set('worker_id', workerId);
    if (eventType) params.set('event_type', eventType);
    if (severity !== 'all') params.set('severity', severity);
    if (correlationId) params.set('correlation_id', correlationId);
    params.set('limit', '200');
    return params.toString();
  });

  const auditQuery = createQuery(() => ({
    queryKey: ['audit', queryString],
    queryFn: () => api(`/api/v1/audit?${queryString}`),
  }));
  const events = $derived(asArray<Record<string, any>>(auditQuery.data, 'events', 'audit_events', 'items'));

  function severityTone(value: string): 'danger' | 'warning' | 'info' | 'muted' {
    const v = value.toUpperCase();
    return v === 'CRITICAL' || v === 'ERROR' ? 'danger' : v === 'WARNING' || v === 'WARN' ? 'warning' : v === 'INFO' ? 'info' : 'muted';
  }
  function clearFilters() {
    search = ''; userId = ''; jobId = ''; workerId = ''; eventType = ''; severity = 'all'; correlationId = '';
  }
</script>

<PageHeader title="Audit" description="Immutable operational audit with correlation IDs. Filter across actor, job, worker, type and severity.">
  {#snippet actions()}<Button variant="ghost" size="sm" onclick={clearFilters}>Clear filters</Button>{/snippet}
</PageHeader>

<div class="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
  <Input label="Search" placeholder="Message or detail…" bind:value={search} />
  <Input label="User ID" bind:value={userId} />
  <Input label="Job ID" bind:value={jobId} />
  <Input label="Worker ID" bind:value={workerId} />
  <Input label="Event type" bind:value={eventType} />
  <Input label="Correlation ID" bind:value={correlationId} />
  <Select label="Severity" bind:value={severity} options={['all', 'INFO', 'WARNING', 'ERROR', 'CRITICAL'].map((s) => ({ value: s, label: s }))} />
</div>

{#if auditQuery.isError}
  <div class="mb-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">Failed to load audit events: {String(auditQuery.error)}</div>
{/if}

{#if auditQuery.isPending}
  <div class="h-40 animate-pulse rounded-lg border bg-muted/40"></div>
{:else if events.length === 0}
  <Empty title="No audit events" description="Adjust filters or generate activity through the API playground." />
{:else}
  <Table>
    <thead><tr><th>Time</th><th>Type</th><th>Severity</th><th>Actor</th><th>Job</th><th>Worker</th><th>Correlation</th><th></th></tr></thead>
    <tbody>
      {#each events as event (event.id ?? `${event.occurred_at}-${event.event_type}-${event.correlation_id}`)}
        <tr>
          <td class="whitespace-nowrap text-xs text-muted-foreground">{event.occurred_at ? new Date(event.occurred_at).toLocaleString() : '—'}</td>
          <td class="font-mono text-xs">{event.event_type ?? event.type ?? '—'}</td>
          <td><Badge tone={severityTone(String(event.severity ?? 'INFO'))}>{event.severity ?? 'INFO'}</Badge></td>
          <td class="text-xs">{event.user_id ?? event.actor ?? '—'}</td>
          <td class="font-mono text-xs">{event.job_id ?? '—'}</td>
          <td class="font-mono text-xs">{event.worker_id ?? '—'}</td>
          <td class="font-mono text-xs">{event.correlation_id ?? '—'}</td>
          <td class="text-right"><Button variant="ghost" size="sm" onclick={() => (selected = event)}>Detail</Button></td>
        </tr>
      {/each}
    </tbody>
  </Table>
{/if}

<Dialog open={selected !== null} onclose={() => (selected = null)} title={`Audit event — ${selected?.event_type ?? selected?.type ?? ''}`}>
  <pre class="max-h-80 overflow-auto rounded-md bg-muted p-3 text-xs">{JSON.stringify(selected, null, 2)}</pre>
</Dialog>
