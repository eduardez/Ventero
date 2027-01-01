<!-- File: src/routes/(dashboard)/jobs/+page.svelte
 * Purpose: Jobs dashboard — filterable table, detail dialog with live SSE logs,
 *          attempts, timeline, metrics, artifacts and lifecycle actions.
 * Backlinks: /api/v1/jobs, /api/v1/jobs/[id]/*, /api/v1/jobs/[id]/logs
 -->
<script lang="ts">
  import { createMutation, createQuery, useQueryClient } from '@tanstack/svelte-query';
  import { page } from '$app/state';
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

  const isAdmin = $derived(page.data.user?.role === 'admin');
  const queryClient = useQueryClient();
  const jobsQuery = createQuery(() => ({
    queryKey: ['jobs'],
    queryFn: () => api('/api/v1/jobs'),
    refetchInterval: 10_000,
  }));
  const jobs = $derived(asArray<Record<string, any>>(jobsQuery.data, 'jobs', 'items'));
  let search = $state('');
  let stateFilter = $state('all');
  let selectedId = $state<string | null>(null);
  let tab = $state('overview');
  let logs = $state<string[]>([]);
  let logSource: EventSource | null = null;
  let logError = $state('');
  const currentId = $derived(selectedId ?? '');

  const jobId = (j: Record<string, any>) => String(j.id ?? j.job_id ?? j.display_id ?? '');
  const ownerOf = (j: Record<string, any>) => String(j.owner ?? j.owner_discord_user_id ?? '');
  const imageOf = (j: Record<string, any>) => String(j.image_alias ?? j.image ?? '');

  const filtered = $derived(jobs.filter((j) => {
    const text = `${j.display_id ?? ''} ${jobId(j)} ${j.repo ?? ''} ${ownerOf(j)}`.toLowerCase();
    return text.includes(search.toLowerCase()) && (stateFilter === 'all' || String(j.state) === stateFilter);
  }));
  const states = $derived(['all', ...new Set(jobs.map((j) => String(j.state ?? 'UNKNOWN')))]);

  const detailQuery = createQuery(() => ({
    queryKey: ['job', selectedId],
    queryFn: () => api<Record<string, any>>(`/api/v1/jobs/${encodeURIComponent(selectedId!)}`),
    enabled: selectedId !== null,
    refetchInterval: selectedId ? 5_000 : false,
  }));
  const detail = $derived(detailQuery.data ?? null);
  const selected = $derived(detail?.job ?? jobs.find((j) => jobId(j) === selectedId) ?? null);
  const selectedState = $derived(String(selected?.state ?? ''));

  const metricsQuery = createQuery(() => ({
    queryKey: ['job-metrics', selectedId],
    queryFn: () => api<Record<string, any>>(`/api/v1/jobs/${encodeURIComponent(selectedId!)}/metrics`),
    enabled: selectedId !== null && tab === 'metrics',
  }));
  const artifactsQuery = createQuery(() => ({
    queryKey: ['job-artifacts', selectedId],
    queryFn: () => api<Record<string, any>>(`/api/v1/jobs/${encodeURIComponent(selectedId!)}/artifacts`),
    enabled: selectedId !== null && tab === 'artifacts',
  }));
  const syncQuery = createQuery(() => ({
    queryKey: ['outbox-sync'],
    queryFn: () => api<Record<string, any>>('/api/v1/outbox'),
    enabled: tab === 'sync',
    refetchInterval: tab === 'sync' ? 5_000 : false,
  }));
  const syncState = $derived(syncQuery.data ?? null);
  const metrics = $derived(asArray<Record<string, any>>(metricsQuery.data, 'metrics', 'points'));
  const artifacts = $derived(asArray<Record<string, any>>(artifactsQuery.data, 'artifacts', 'items'));

  function openJob(job: Record<string, any>) {
    selectedId = jobId(job);
    tab = 'overview';
    logs = [];
    logError = '';
    hydrateLogs(selectedId);
  }
  async function hydrateLogs(id: string) {
    try {
      const data = await api<Record<string, any>>(`/api/v1/jobs/${encodeURIComponent(id)}/logs`);
      const lines = Array.isArray(data) ? data : data?.lines ?? [];
      logs = lines.map((line: unknown) => typeof line === 'string' ? line : JSON.stringify(line));
    } catch { /* SSE will stream when available */ }
    connectSse(id);
  }
  function connectSse(id: string) {
    logSource?.close();
    try {
      logSource = new EventSource(`/api/v1/jobs/${encodeURIComponent(id)}/logs/stream`);
      const push = (line: string) => { logs = [...logs.slice(-998), line]; };
      logSource.addEventListener('log', (event) => {
        try {
          const payload = JSON.parse((event as MessageEvent).data) as { line?: string };
          push(payload.line ?? String((event as MessageEvent).data));
        } catch {
          push(String((event as MessageEvent).data));
        }
      });
      logSource.addEventListener('done', () => logSource?.close());
      logSource.addEventListener('error', () => {
        logError = 'Live log stream ended; showing fetched lines.';
        logSource?.close();
      });
      logSource.onerror = () => {
        logError = 'Live log stream unavailable; showing fetched lines.';
        logSource?.close();
      };
    } catch { logError = 'SSE is not supported in this browser.'; }
  }
  function closeJob() {
    logSource?.close(); logSource = null;
    selectedId = null;
  }

  const actionMutation = createMutation(() => ({
    mutationFn: ({ id, action, body }: { id: string; action: string; body?: Record<string, unknown> }) =>
      api(`/api/v1/jobs/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: JSON.stringify(body ?? {}) }),
    onSuccess: (_d, vars) => {
      toast(`Job ${vars.action} accepted`, 'success');
      queryClient.invalidateQueries({ queryKey: ['jobs'] });
      queryClient.invalidateQueries({ queryKey: ['job', vars.id] });
    },
    onError: (err) => toast(String(err), 'error'),
  }));

  const cancelableStates = ['VALIDATING', 'PENDING_REVIEW', 'APPROVED', 'WAITING_FOR_RESOURCES', 'QUEUED', 'STARTING', 'RUNNING', 'CANCELLING'];
  const retryableStates = ['FAILED', 'TIMED_OUT', 'INTERRUPTED'];
  const dispatchableStates = ['APPROVED', 'WAITING_FOR_RESOURCES', 'FAILED', 'TIMED_OUT', 'INTERRUPTED'];
</script>

<PageHeader title="Jobs">
  {#snippet meta()}
    <span>Validation → review → dispatch → audit</span>
    <span>{filtered.length} / {jobs.length} jobs</span>
  {/snippet}
  {#snippet actions()}
    {#if isAdmin}<Button href="/jobs/new">Create job</Button>{/if}
  {/snippet}
</PageHeader>

<div class="grid gap-3 sm:grid-cols-3">
  <Input label="Search" placeholder="Display ID, repo, owner…" bind:value={search} />
  <Select label="State" bind:value={stateFilter} options={states.map((s) => ({ value: s, label: s }))} />
  <div class="flex items-end pb-1"><Badge tone="muted">{filtered.length} / {jobs.length} jobs</Badge></div>
</div>

{#if jobsQuery.isError}
  <div class="banner banner--danger" role="alert">Failed to load jobs: {String(jobsQuery.error)}</div>
{/if}

{#if jobsQuery.isPending}
  <div class="surface-card h-40 animate-pulse"></div>
{:else if filtered.length === 0}
  <Empty title="No jobs match" description="Create a job or clear filters." icon="jobs">
    {#snippet action()}{#if isAdmin}<Button size="sm" href="/jobs/new">Create job</Button>{/if}{/snippet}
  </Empty>
{:else}
  <Table>
    <thead><tr><th>Display ID</th><th>Repo / SHA</th><th>Owner</th><th>State</th><th>Priority</th><th>Created</th><th></th></tr></thead>
    <tbody>
      {#each filtered as job (jobId(job))}
        <tr>
          <td class="font-mono text-xs">{job.display_id ?? jobId(job)}</td>
          <td class="max-w-64 truncate">{job.repo ?? '—'} <span class="font-mono text-xs text-muted-foreground">{String(job.commit_sha ?? '').slice(0, 8)}</span></td>
          <td class="font-mono text-xs text-muted-foreground">{ownerOf(job) || '—'}</td>
          <td><StatusPill state={String(job.state ?? 'UNKNOWN')} /></td>
          <td class="tabular-nums">{job.priority ?? '—'}</td>
          <td class="whitespace-nowrap text-xs text-muted-foreground">{job.created_at ? new Date(job.created_at).toLocaleString() : '—'}</td>
          <td class="text-right"><Button variant="ghost" size="sm" onclick={() => openJob(job)}>Open</Button></td>
        </tr>
      {/each}
    </tbody>
  </Table>
{/if}

<Dialog open={selectedId !== null} onclose={closeJob} title={`Job ${selected?.display_id ?? (selectedId ?? '')}`}>
  {#if selectedId}
    {#if detailQuery.isError}
      <div class="banner banner--danger mb-3 text-xs" role="alert">Failed to load job detail: {String(detailQuery.error)}</div>
    {/if}
    <Tabs bind:value={tab} items={[
      { value: 'overview', label: 'Overview' },
      { value: 'logs', label: 'Live Logs' },
      { value: 'attempts', label: 'Attempts' },
      { value: 'timeline', label: 'Timeline' },
      { value: 'metrics', label: 'Metrics' },
      { value: 'artifacts', label: 'Artifacts' },
      { value: 'sync', label: 'ClearML Sync' },
    ]}>
      {#snippet children(current)}
        {#if current === 'overview'}
          {#if selected}
                <dl class="space-y-2 text-sm">
              <div class="flex items-center justify-between"><dt class="text-muted-foreground">State</dt><dd><StatusPill state={String(selected.state ?? 'UNKNOWN')} /></dd></div>
              <div class="flex items-center justify-between"><dt class="text-muted-foreground">Repo</dt><dd class="font-mono text-xs">{selected.repo ?? '—'}</dd></div>
              <div class="flex items-center justify-between"><dt class="text-muted-foreground">Commit</dt><dd class="font-mono text-xs">{selected.commit_sha ?? '—'}</dd></div>
              <div class="flex items-center justify-between gap-4"><dt class="text-muted-foreground">Image</dt><dd class="truncate font-mono text-xs">{imageOf(selected) || '—'}</dd></div>
              <div class="flex items-center justify-between"><dt class="text-muted-foreground">VRAM required</dt><dd class="tabular-nums">{selected.vram_gb_required ?? '—'} GB</dd></div>
              <div class="flex items-center justify-between"><dt class="text-muted-foreground">BF16</dt><dd>{selected.needs_bf16 ? 'Required' : 'Not required'}</dd></div>
              <div class="flex items-center justify-between"><dt class="text-muted-foreground">Trust profile</dt><dd class="font-mono text-xs">{selected.trust_profile ?? '—'}</dd></div>
              <div class="flex items-center justify-between"><dt class="text-muted-foreground">Attempts</dt><dd class="tabular-nums">{selected.attempts ?? 0}</dd></div>
              <div class="flex items-center justify-between"><dt class="text-muted-foreground">Worker</dt><dd class="font-mono text-xs">{selected.worker_id ?? detail?.attempts?.at(-1)?.worker_id ?? '—'}</dd></div>
            </dl>
          {/if}
        {:else if current === 'logs'}
          {#if logError}<p class="banner banner--warning mb-2 text-xs">{logError}</p>{/if}
          <pre class="max-h-64 min-h-24 overflow-auto rounded-[0.625rem] bg-foreground/[0.06] p-3 font-mono text-xs">{logs.length ? logs.join('\n') : 'No log output yet.'}</pre>
        {:else if current === 'attempts'}
          <pre class="max-h-64 overflow-auto rounded-[0.625rem] bg-foreground/[0.06] p-3 font-mono text-xs">{JSON.stringify(detail?.attempts ?? [], null, 2)}</pre>
        {:else if current === 'timeline'}
          <pre class="max-h-64 overflow-auto rounded-[0.625rem] bg-foreground/[0.06] p-3 font-mono text-xs">{JSON.stringify(detail?.events ?? [], null, 2)}</pre>
        {:else if current === 'metrics'}
          {#if metricsQuery.isPending}
            <div class="h-24 animate-pulse rounded-[0.625rem] bg-foreground/[0.06]"></div>
          {:else if metricsQuery.isError}
            <p class="banner banner--danger text-xs">Failed to load metrics: {String(metricsQuery.error)}</p>
          {:else if metrics.length === 0}
            <p class="text-sm text-muted-foreground">No metrics recorded yet.</p>
          {:else}
            <pre class="max-h-64 overflow-auto rounded-[0.625rem] bg-foreground/[0.06] p-3 font-mono text-xs">{JSON.stringify(metrics, null, 2)}</pre>
          {/if}
        {:else if current === 'sync'}
          {#if syncQuery.isPending}
            <div class="h-24 animate-pulse rounded-[0.625rem] bg-foreground/[0.06]"></div>
          {:else if syncQuery.isError}
            <p class="banner banner--danger text-xs">Failed to load sync state: {String(syncQuery.error)}</p>
          {:else if syncState}
            <dl class="space-y-2 text-sm">
              <div class="flex items-center justify-between"><dt class="text-muted-foreground">ClearML configured</dt><dd>{syncState.clearml_configured ? 'yes' : 'no (outbox stays pending)'}</dd></div>
              <div class="flex items-center justify-between"><dt class="text-muted-foreground">Outbox pending</dt><dd class="tabular-nums">{syncState.outbox?.pending ?? 0}</dd></div>
              <div class="flex items-center justify-between"><dt class="text-muted-foreground">Outbox processed</dt><dd class="tabular-nums">{syncState.outbox?.processed ?? 0}</dd></div>
            </dl>
            <pre class="mt-3 max-h-64 overflow-auto rounded-[0.625rem] bg-foreground/[0.06] p-3 font-mono text-xs">{JSON.stringify(syncState.tasks ?? [], null, 2)}</pre>
          {/if}
        {:else}
          {#if artifactsQuery.isPending}
            <div class="h-24 animate-pulse rounded-[0.625rem] bg-foreground/[0.06]"></div>
          {:else if artifactsQuery.isError}
            <p class="banner banner--danger text-xs">Failed to load artifacts: {String(artifactsQuery.error)}</p>
          {:else if artifacts.length === 0}
            <p class="text-sm text-muted-foreground">No artifacts recorded yet.</p>
          {:else}
            <ul class="space-y-2 text-sm">
              {#each artifacts as artifact (artifact.id)}
                <li class="flex items-center justify-between gap-3">
                  <span class="min-w-0 truncate font-mono text-xs">{artifact.name}</span>
                  <span class="text-xs text-muted-foreground">{artifact.kind}{artifact.size_bytes ? ` · ${artifact.size_bytes} B` : ''}</span>
                  {#if String(artifact.uri ?? '').startsWith('data:')}
                    <a class="text-xs underline" href={`/api/v1/jobs/${encodeURIComponent(selectedId ?? '')}/artifacts?download=${encodeURIComponent(artifact.id)}`}>Download</a>
                  {:else}
                    <span class="text-xs text-muted-foreground">metadata only</span>
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}
        {/if}
      {/snippet}
    </Tabs>
    <div class="mt-4 flex flex-wrap gap-2 border-t border-foreground/10 pt-4">
      {#if selected}
        {#if selectedState === 'VALIDATING'}
          <Button size="sm" variant="outline" disabled={actionMutation.isPending} onclick={() => actionMutation.mutate({ id: currentId, action: 'validate' })}>Validate</Button>
        {/if}
        {#if isAdmin}
          {#if selectedState === 'PENDING_REVIEW'}
            <Button size="sm" variant="outline" disabled={actionMutation.isPending} onclick={() => actionMutation.mutate({ id: currentId, action: 'approve' })}>Approve &amp; dispatch</Button>
            <Button size="sm" variant="outline" disabled={actionMutation.isPending} onclick={() => actionMutation.mutate({ id: currentId, action: 'reject' })}>Reject</Button>
          {/if}
          {#if dispatchableStates.includes(selectedState)}
            <Button size="sm" disabled={actionMutation.isPending} onclick={() => actionMutation.mutate({ id: currentId, action: 'dispatch' })}>Dispatch</Button>
          {/if}
          {#if retryableStates.includes(selectedState)}
            <Button size="sm" disabled={actionMutation.isPending} onclick={() => actionMutation.mutate({ id: currentId, action: 'retry' })}>Retry</Button>
          {/if}
          {#if cancelableStates.includes(selectedState)}
            <Button size="sm" variant="destructive" disabled={actionMutation.isPending} onclick={() => actionMutation.mutate({ id: currentId, action: 'cancel' })}>Cancel job</Button>
          {/if}
          <Button size="sm" variant="ghost" disabled={actionMutation.isPending} onclick={() => actionMutation.mutate({ id: currentId, action: 'clone' })}>Clone</Button>
        {/if}
      {/if}
    </div>
  {/if}
</Dialog>
