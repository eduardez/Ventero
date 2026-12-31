<!-- File: src/routes/(dashboard)/overview/+page.svelte
 * Purpose: Operational overview — pool/worker/job summaries, error categories and queue snapshot.
 * Backlinks: /api/v1/workers, /api/v1/jobs, /api/v1/queue, /api/v1/overview
 * Last: 2025-12-30 -->
<script lang="ts">
  import { createQuery } from '@tanstack/svelte-query';
  import { api, asArray } from '$lib/api';
  import PageHeader from '$lib/components/aspa/page-header.svelte';
  import Stat from '$lib/components/ui/stat.svelte';
  import Badge from '$lib/components/ui/badge.svelte';
  import Empty from '$lib/components/ui/empty.svelte';
  import StatusPill from '$lib/components/ui/status-pill.svelte';
  import Icon from '$lib/components/ui/icon.svelte';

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

<PageHeader title="Overview" description="Live operational snapshot from PostgreSQL-backed state; no fabricated metrics." />

{#if error}
  <div class="mb-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">Failed to load overview: {String(error)}</div>
{/if}

{#if loading}
  <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
    {#each Array(4) as _}
      <div class="h-24 animate-pulse rounded-lg border bg-muted/50"></div>
    {/each}
  </div>
{:else}
  <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
    <Stat label="Workers available" value={availableWorkers} hint={`${workers.length} total tracked`} />
    <Stat label="Active jobs" value={activeJobs} hint={`${jobs.length} total jobs`} />
    <Stat label="Failed / timed out" value={failedJobs} hint="requires operator attention" />
    <Stat label="Pool VRAM" value={`${totalVram} GB`} hint={`${reservations.length} active reservations`} />
  </div>

  <div class="mt-6 grid gap-6 lg:grid-cols-2">
    <section class="rounded-lg border bg-card p-4">
      <div class="mb-3 flex items-center justify-between">
        <h2 class="text-sm font-semibold">Worker states</h2>
        <Badge tone="muted">{workers.length} workers</Badge>
      </div>
      {#if workers.length === 0}
        <Empty title="No workers registered" description="Workers appear after discovery or seeded inventory." />
      {:else}
        <ul class="space-y-2">
          {#each workers.slice(0, 8) as worker (worker.id ?? worker.worker_id ?? worker.name)}
            <li class="flex items-center justify-between rounded-md border px-3 py-2 text-sm">
              <span class="font-medium">{worker.name ?? worker.id ?? worker.worker_id ?? 'worker'}</span>
              <span class="flex items-center gap-2 text-xs text-muted-foreground">
                {worker.gpu_type ?? worker.gpu ?? ''}
                <StatusPill state={String(worker.state ?? worker.status ?? 'UNKNOWN')} />
              </span>
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    <section class="rounded-lg border bg-card p-4">
      <div class="mb-3 flex items-center justify-between">
        <h2 class="text-sm font-semibold">Error categories</h2>
        <Badge tone="muted">{errorCategories.reduce((sum, [, n]) => sum + n, 0)} events</Badge>
      </div>
      {#if errorCategories.length === 0}
        <Empty title="No failed jobs" description="Failure categories will appear here as jobs terminate abnormally." />
      {:else}
        <ul class="space-y-2">
          {#each errorCategories as [state, count] (state)}
            <li class="flex items-center justify-between rounded-md border px-3 py-2 text-sm">
              <StatusPill {state} />
              <span class="tabular-nums font-medium">{count}</span>
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    <section class="rounded-lg border bg-card p-4 lg:col-span-2">
      <div class="mb-3 flex items-center justify-between">
        <h2 class="text-sm font-semibold">Recent jobs</h2>
        <a class="text-xs text-primary hover:underline" href="/jobs">View all jobs →</a>
      </div>
      {#if jobs.length === 0}
        <Empty title="No jobs yet" description="Create a job from the Jobs page to begin validation and review.">
          {#snippet action()}<a class="inline-flex h-9 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground" href="/jobs/new">Create job</a>{/snippet}
        </Empty>
      {:else}
        <ul class="divide-y">
          {#each jobs.slice(0, 8) as job (job.id ?? job.display_id ?? job.job_id)}
            <li class="flex items-center justify-between gap-3 py-2 text-sm">
              <span class="font-mono text-xs">{job.display_id ?? job.id ?? job.job_id}</span>
              <span class="truncate text-muted-foreground">{job.repo ?? job.image ?? ''}</span>
              <StatusPill state={String(job.state ?? 'UNKNOWN')} />
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  </div>
{/if}
