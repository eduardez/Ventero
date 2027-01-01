<!-- File: src/routes/(dashboard)/overview/+page.svelte
 * Purpose: Operational overview — pool/worker/job summaries, error categories and queue snapshot.
 * Backlinks: /api/v1/workers, /api/v1/jobs, /api/v1/queue, /api/v1/overview
 -->
<script lang="ts">
  import { createQuery } from '@tanstack/svelte-query';
  import { page } from '$app/state';
  import { api, asArray } from '$lib/api';
  import PageHeader from '$lib/components/aspa/page-header.svelte';
  import Stat from '$lib/components/ui/stat.svelte';
  import Badge from '$lib/components/ui/badge.svelte';
  import Button from '$lib/components/ui/button.svelte';
  import Empty from '$lib/components/ui/empty.svelte';
  import StatusPill from '$lib/components/ui/status-pill.svelte';

  const isAdmin = $derived(page.data.user?.role === 'admin');
  const workersQuery = createQuery(() => ({
    queryKey: ['workers'],
    queryFn: () => api('/api/v1/workers'),
    refetchInterval: 15_000,
  }));
  const jobsQuery = createQuery(() => ({
    queryKey: ['jobs'],
    queryFn: () => api('/api/v1/jobs'),
    refetchInterval: 15_000,
  }));
  const queueQuery = createQuery(() => ({
    queryKey: ['queue'],
    queryFn: () => api('/api/v1/queue'),
    refetchInterval: 15_000,
  }));

  const workers = $derived(asArray<Record<string, any>>(workersQuery.data, 'workers', 'items'));
  const jobs = $derived(asArray<Record<string, any>>(jobsQuery.data, 'jobs', 'items'));
  const queueData = $derived(queueQuery.data as Record<string, any> | null);

  const availableWorkers = $derived(workers.filter((w) => w.state === 'AVAILABLE' || w.status === 'available').length);
  const activeJobs = $derived(jobs.filter((j) => ['RUNNING', 'STARTING', 'QUEUED', 'WAITING_FOR_RESOURCES'].includes(String(j.state))).length);
  const failedJobs = $derived(jobs.filter((j) => ['FAILED', 'TIMED_OUT'].includes(String(j.state))).length);
  const totalVram = $derived(workers.reduce((sum, w) => sum + Number(w.gpu_memory_gb ?? w.vram_gb ?? 0), 0));
  const reservations = $derived(asArray<Record<string, any>>(queueData, 'reservations'));

  const errorCategories = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const job of jobs) {
      const state = String(job.state ?? 'UNKNOWN');
      if (['FAILED', 'TIMED_OUT', 'INTERRUPTED', 'REJECTED', 'BLOCKED'].includes(state)) {
        counts.set(state, (counts.get(state) ?? 0) + 1);
      }
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  });

  const loading = $derived(workersQuery.isPending || jobsQuery.isPending || queueQuery.isPending);
  const error = $derived(workersQuery.error || jobsQuery.error || queueQuery.error);
</script>

<PageHeader title="Overview">
  {#snippet meta()}
    <span>Live PostgreSQL-backed snapshot</span>
    <span>{workers.length} workers · {jobs.length} jobs · {reservations.length} reservations</span>
  {/snippet}
</PageHeader>

{#if error}
  <div class="banner banner--danger" role="alert">Failed to load overview: {String(error)}</div>
{/if}

{#if loading}
  <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
    {#each Array(4) as _}
      <div class="surface-card h-24 animate-pulse"></div>
    {/each}
  </div>
{:else}
  <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
    <Stat label="Workers available" value={availableWorkers} hint={`${workers.length} total tracked`} />
    <Stat label="Active jobs" value={activeJobs} hint={`${jobs.length} total jobs`} />
    <Stat label="Failed / timed out" value={failedJobs} hint="requires operator attention" tone={failedJobs > 0 ? 'danger' : 'default'} />
    <Stat label="Pool VRAM" value={`${totalVram} GB`} hint={`${reservations.length} active reservations`} />
  </div>

  <div class="grid gap-6 lg:grid-cols-2">
    <section class="surface-card p-4">
      <div class="mb-2 flex items-center justify-between">
        <h2 class="font-display text-sm font-semibold">Worker states</h2>
        <Badge tone="muted">{workers.length} workers</Badge>
      </div>
      {#if workers.length === 0}
        <Empty title="No workers registered" description="Workers appear after node enrollment or ClearML discovery." icon="workers" />
      {:else}
        <ul class="list-reset">
          {#each workers.slice(0, 8) as worker (worker.id ?? worker.worker_id ?? worker.name)}
            <li class="list-row justify-between">
              <span class="text-sm font-medium">{worker.name ?? worker.id ?? worker.worker_id ?? 'worker'}</span>
              <span class="flex items-center gap-2 text-xs text-muted-foreground">
                {worker.gpu_type ?? worker.gpu ?? ''}
                <StatusPill state={String(worker.state ?? worker.status ?? 'UNKNOWN')} />
              </span>
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    <section class="surface-card p-4">
      <div class="mb-2 flex items-center justify-between">
        <h2 class="font-display text-sm font-semibold">Error categories</h2>
        <Badge tone="muted">{errorCategories.reduce((sum, [, n]) => sum + n, 0)} events</Badge>
      </div>
      {#if errorCategories.length === 0}
        <Empty title="No failed jobs" description="Failure categories will appear here as jobs terminate abnormally." icon="audit" />
      {:else}
        <ul class="list-reset">
          {#each errorCategories as [state, count] (state)}
            <li class="list-row justify-between">
              <StatusPill {state} />
              <span class="font-mono text-xs font-medium tabular-nums">{count}</span>
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    <section class="surface-card p-4 lg:col-span-2">
      <div class="mb-2 flex items-center justify-between">
        <h2 class="font-display text-sm font-semibold">Recent jobs</h2>
        <Button variant="link" size="sm" href="/jobs">View all jobs</Button>
      </div>
      {#if jobs.length === 0}
        <Empty
          title="No jobs yet"
          description={isAdmin ? 'Create a job from the Jobs page to begin validation and review.' : 'Jobs appear here once an admin launches one or a Discord submission is confirmed.'}
          icon="jobs"
        >
          {#snippet action()}{#if isAdmin}<Button size="sm" href="/jobs/new">Create job</Button>{/if}{/snippet}
        </Empty>
      {:else}
        <ul class="list-reset">
          {#each jobs.slice(0, 8) as job (job.id ?? job.display_id ?? job.job_id)}
            <li class="list-row justify-between gap-3">
              <span class="font-mono text-xs">{job.display_id ?? job.id ?? job.job_id}</span>
              <span class="min-w-0 flex-1 truncate text-xs text-muted-foreground">{job.repo ?? job.image ?? ''}</span>
              <StatusPill state={String(job.state ?? 'UNKNOWN')} />
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  </div>
{/if}
