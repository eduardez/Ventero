<!-- File: src/routes/(dashboard)/jobs/+page.svelte
 * Purpose: Jobs dashboard — filterable table, detail drawer with live SSE logs, cancel/retry/approve.
 * Backlinks: /api/v1/jobs, /api/v1/jobs/[id]/*, /api/v1/jobs/[id]/logs
 * Last: 2025-12-30 -->
<script lang="ts">
  import { createMutation, createQuery, useQueryClient } from '@tanstack/svelte-query';
  import { api, asArray } from '$lib/api';
  import PageHeader from '$lib/components/aspa/page-header.svelte';
  import Table from '$lib/components/ui/table.svelte';
  import Badge from '$lib/components/ui/badge.svelte';
  import Button from '$lib/components/ui/button.svelte';
  import Dialog from '$lib/components/ui/dialog.svelte';
  import Input from '$lib/components/ui/input.svelte';
  import Select from '$lib/components/ui/select.svelte';
  import Empty from '$lib/components/ui/empty.svelte';
  import StatusPill from '$lib/components/ui/status-pill.svelte';
  import Tabs from '$lib/components/ui/tabs.svelte';
  import { toast } from '$lib/components/ui/toast.svelte';

  const queryClient = useQueryClient();
  const jobsQuery = createQuery(() => ({
    queryKey: ['jobs'],
    queryFn: () => api('/api/v1/jobs'),
    refetchInterval: 10_000,
  }));
  const jobs = $derived(asArray<Record<string, any>>(jobsQuery.data, 'jobs', 'items'));
  let search = $state('');
  let stateFilter = $state('all');
  let selected = $state<Record<string, any> | null>(null);
  let tab = $state('overview');
  let logs = $state<string[]>([]);
  let logSource: EventSource | null = null;
  let logError = $state('');

  const jobId = (j: Record<string, any>) => String(j.id ?? j.job_id ?? j.display_id ?? '');
  const filtered = $derived(jobs.filter((j) => {
    const text = `${j.display_id ?? ''} ${j.id ?? ''} ${j.repo ?? ''} ${j.owner_discord_user_id ?? ''}`.toLowerCase();
    return text.includes(search.toLowerCase()) && (stateFilter === 'all' || String(j.state) === stateFilter);
  }));
  const states = $derived(['all', ...new Set(jobs.map((j) => String(j.state ?? 'UNKNOWN')))]);

  function openJob(job: Record<string, any>) {
    selected = job; tab = 'overview'; logs = []; logError = '';
    hydrateLogs();
  }
  async function hydrateLogs() {
    try {
      const data = await api(`/api/v1/jobs/${encodeURIComponent(jobId(selected!))}/logs`);
      const lines = Array.isArray(data) ? data : (data as any)?.logs ?? [];
      logs = lines.map((line: any) => typeof line === 'string' ? line : JSON.stringify(line));
    } catch { /* SSE will stream when available */ }
    connectSse();
  }
  function connectSse() {
    logSource?.close();
    if (!selected) return;
    try {
      logSource = new EventSource(`/api/v1/jobs/${encodeURIComponent(jobId(selected!))}/logs/stream`);
      logSource.onmessage = (event) => logs = [...logs.slice(-998), event.data];
      logSource.onerror = () => { logError = 'Live log stream unavailable; showing fetched lines.'; logSource?.close(); };
    } catch { logError = 'SSE is not supported in this browser.'; }
  }
  function closeJob() { logSource?.close(); logSource = null; selected = null; }

  const actionMutation = createMutation(() => ({
    mutationFn: ({ id, action, body }: { id: string; action: string; body?: Record<string, unknown> }) =>
      api(`/api/v1/jobs/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: JSON.stringify(body ?? {}) }),
    onSuccess: (_d, vars) => {
      toast(`Job ${vars.action} accepted`, 'success');
      queryClient.invalidateQueries({ queryKey: ['jobs'] });
    },
    onError: (err) => toast(String(err), 'error'),
  }));
</script>

<PageHeader title="Jobs" description="Experiment lifecycle from validation to completion, including live logs and attempts.">
  {#snippet actions()}
    <a class="inline-flex h-9 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground" href="/jobs/new">Create job</a>
  {/snippet}
</PageHeader>

<div class="mb-4 grid gap-3 sm:grid-cols-3">
  <Input label="Search" placeholder="Display ID, repo, owner…" bind:value={search} />
  <Select label="State" bind:value={stateFilter} options={states.map((s) => ({ value: s, label: s }))} />
  <div class="flex items-end"><Badge tone="muted">{filtered.length} / {jobs.length} jobs</Badge></div>
</div>

{#if jobsQuery.isError}
  <div class="mb-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">Failed to load jobs: {String(jobsQuery.error)}</div>
{/if}

{#if jobsQuery.isPending}
  <div class="h-40 animate-pulse rounded-lg border bg-muted/40"></div>
{:else if filtered.length === 0}
  <Empty title="No jobs match" description="Create a job or clear filters." />
{:else}
  <Table>
    <thead><tr><th>Display ID</th><th>Repo / SHA</th><th>Owner</th><th>State</th><th>Priority</th><th>Created</th><th></th></tr></thead>
    <tbody>
      {#each filtered as job (jobId(job))}
        <tr>
          <td class="font-mono text-xs">{job.display_id ?? jobId(job)}</td>
          <td class="max-w-64 truncate">{job.repo ?? '—'} <span class="font-mono text-xs text-muted-foreground">{String(job.commit_sha ?? '').slice(0, 8)}</span></td>
          <td class="text-xs text-muted-foreground">{job.owner_discord_user_id ?? '—'}</td>
          <td><StatusPill state={String(job.state ?? 'UNKNOWN')} /></td>
          <td class="tabular-nums">{job.priority ?? '—'}</td>
          <td class="whitespace-nowrap text-xs text-muted-foreground">{job.created_at ? new Date(job.created_at).toLocaleString() : '—'}</td>
          <td class="text-right"><Button variant="ghost" size="sm" onclick={() => openJob(job)}>Open</Button></td>
        </tr>
      {/each}
    </tbody>
  </Table>
{/if}

<Dialog open={selected !== null} onclose={closeJob} title={`Job ${selected?.display_id ?? (selected ? jobId(selected!) : '')}`}>
  {#if selected}
    <Tabs bind:value={tab} items={[
      { value: 'overview', label: 'Overview' },
      { value: 'logs', label: 'Live Logs' },
      { value: 'attempts', label: 'Attempts' },
      { value: 'timeline', label: 'Timeline' },
      { value: 'artifacts', label: 'Artifacts' },
    ]}>
      {#snippet children(current)}
        {#if current === 'overview'}
          <div class="space-y-2">
            <div class="flex justify-between"><span class="text-muted-foreground">State</span><StatusPill state={String(selected!.state ?? 'UNKNOWN')} /></div>
            <div class="flex justify-between"><span class="text-muted-foreground">Repo</span><span class="font-mono text-xs">{selected!.repo ?? '—'}</span></div>
            <div class="flex justify-between"><span class="text-muted-foreground">Image</span><span class="font-mono text-xs">{selected!.image ?? '—'}</span></div>
            <div class="flex justify-between"><span class="text-muted-foreground">VRAM required</span><span>{selected!.vram_gb_required ?? '—'} GB</span></div>
            <div class="flex justify-between"><span class="text-muted-foreground">BF16</span><span>{selected!.needs_bf16 ? 'Required' : 'Not required'}</span></div>
            <div class="flex justify-between"><span class="text-muted-foreground">Worker</span><span>{selected!.worker_id ?? '—'}</span></div>
          </div>
        {:else if current === 'logs'}
          {#if logError}<p class="mb-2 text-xs text-amber-600">{logError}</p>{/if}
          <pre class="max-h-64 min-h-24 overflow-auto rounded-md bg-muted p-2 text-xs">{logs.length ? logs.join('\n') : 'No log output yet.'}</pre>
        {:else if current === 'attempts'}
          <pre class="max-h-64 overflow-auto rounded-md bg-muted p-2 text-xs">{JSON.stringify(selected!.attempts ?? selected!.job_attempts ?? [], null, 2)}</pre>
        {:else if current === 'timeline'}
          <pre class="max-h-64 overflow-auto rounded-md bg-muted p-2 text-xs">{JSON.stringify(selected!.events ?? selected!.timeline ?? [], null, 2)}</pre>
        {:else}
          <pre class="max-h-64 overflow-auto rounded-md bg-muted p-2 text-xs">{JSON.stringify(selected!.artifacts ?? selected!.artifact_references ?? [], null, 2)}</pre>
        {/if}
      {/snippet}
    </Tabs>
    <div class="mt-4 flex flex-wrap gap-2 border-t pt-4">
      {#if ['SUBMITTED', 'VALIDATING', 'PENDING_REVIEW', 'APPROVED', 'WAITING_FOR_RESOURCES', 'QUEUED', 'STARTING', 'RUNNING'].includes(String(selected!.state))}
        <Button size="sm" variant="destructive" disabled={actionMutation.isPending} onclick={() => actionMutation.mutate({ id: jobId(selected!), action: 'cancel' })}>Cancel job</Button>
      {/if}
      {#if ['FAILED', 'TIMED_OUT', 'INTERRUPTED'].includes(String(selected!.state))}
        <Button size="sm" disabled={actionMutation.isPending} onclick={() => actionMutation.mutate({ id: jobId(selected!), action: 'retry' })}>Retry</Button>
      {/if}
      {#if String(selected!.state) === 'PENDING_REVIEW'}
        <Button size="sm" variant="outline" disabled={actionMutation.isPending} onclick={() => actionMutation.mutate({ id: jobId(selected!), action: 'approve' })}>Approve</Button>
        <Button size="sm" variant="outline" disabled={actionMutation.isPending} onclick={() => actionMutation.mutate({ id: jobId(selected!), action: 'reject' })}>Reject</Button>
      {/if}
      <Button size="sm" variant="ghost" onclick={() => actionMutation.mutate({ id: jobId(selected!), action: 'clone' })}>Clone</Button>
    </div>
  {/if}
</Dialog>
