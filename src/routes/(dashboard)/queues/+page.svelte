<!-- File: src/routes/(dashboard)/queues/+page.svelte
 * Purpose: Queues & Scheduler — queue state, active reservations, last reconciliation, scheduling preview.
 * Backlinks: /api/v1/queue, /api/v1/scheduling/simulate
 * Last: 2025-12-30 -->
<script lang="ts">
  import { createMutation, createQuery, useQueryClient } from '@tanstack/svelte-query';
  import { api, asArray } from '$lib/api';
  import PageHeader from '$lib/components/aspa/page-header.svelte';
  import Card from '$lib/components/ui/card.svelte';
  import Table from '$lib/components/ui/table.svelte';
  import Badge from '$lib/components/ui/badge.svelte';
  import Button from '$lib/components/ui/button.svelte';
  import Input from '$lib/components/ui/input.svelte';
  import Select from '$lib/components/ui/select.svelte';
  import Empty from '$lib/components/ui/empty.svelte';
  import { toast } from '$lib/components/ui/toast.svelte';

  const queryClient = useQueryClient();
  const queueQuery = createQuery(() => ({
    queryKey: ['queue'],
    queryFn: () => api('/api/v1/queue'),
    refetchInterval: 10_000,
  }));
  const reservations = $derived(asArray<Record<string, any>>(queueQuery.data, 'reservations'));
  const queues = $derived(asArray<Record<string, any>>(queueQuery.data, 'queues'));
  const queueData = $derived((queueQuery.data ?? {}) as Record<string, any>);

  let needs_bf16 = $state('false');
  let vram_gb_required = $state('4');
  let trust_profile = $state('TRUSTED_SMOKE');
  let priority = $state('1');

  const simulateMutation = createMutation(() => ({
    mutationFn: () => api('/api/v1/scheduling/simulate', {
      method: 'POST',
      body: JSON.stringify({
        job: { needs_bf16: needs_bf16 === 'true', vram_gb_required: Number(vram_gb_required), trust_profile, priority: Number(priority) },
      }),
    }),
    onError: (err) => toast(`Preview failed: ${String(err)}`, 'error'),
  }));

  function reconcile() {
    queryClient.invalidateQueries({ queryKey: ['queue'] });
    toast('Queue state refreshed', 'info');
  }
</script>

<PageHeader title="Queues & Scheduler" description="Scheduler state, resource reservations with expiry, and deterministic dry-run scheduling preview.">
  {#snippet actions()}<Button variant="outline" size="sm" onclick={reconcile}>Refresh</Button>{/snippet}
</PageHeader>

{#if queueQuery.isError}
  <div class="mb-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">Failed to load queue: {String(queueQuery.error)}</div>
{/if}

<div class="grid gap-4 sm:grid-cols-3">
  <Card class="p-4"><div class="text-xs uppercase text-muted-foreground">Active reservations</div><div class="mt-1 text-2xl font-semibold tabular-nums">{reservations.length}</div></Card>
  <Card class="p-4"><div class="text-xs uppercase text-muted-foreground">Queues</div><div class="mt-1 text-2xl font-semibold tabular-nums">{queues.length}</div></Card>
  <Card class="p-4"><div class="text-xs uppercase text-muted-foreground">Last reconciliation</div><div class="mt-1 text-sm font-medium">{queueData.last_reconciled_at ?? queueData.last_reconciliation ?? '—'}</div></Card>
</div>

<section class="mt-6">
  <h2 class="mb-3 text-sm font-semibold">Resource reservations</h2>
  {#if reservations.length === 0}
    <Empty title="No active reservations" description="Reservations appear when the scheduler claims a worker for an approved job." />
  {:else}
    <Table>
      <thead><tr><th>Job</th><th>Worker</th><th>Active</th><th>Expires</th><th>Created</th></tr></thead>
      <tbody>
        {#each reservations as reservation (reservation.id ?? `${reservation.job_id}-${reservation.worker_id}`)}
          <tr>
            <td class="font-mono text-xs">{reservation.job_id ?? reservation.job ?? '—'}</td>
            <td>{reservation.worker_id ?? reservation.worker ?? '—'}</td>
            <td><Badge tone={reservation.active === false ? 'muted' : 'success'}>{reservation.active === false ? 'inactive' : 'active'}</Badge></td>
            <td class="text-xs text-muted-foreground">{reservation.expires_at ? new Date(reservation.expires_at).toLocaleString() : '—'}</td>
            <td class="text-xs text-muted-foreground">{reservation.created_at ? new Date(reservation.created_at).toLocaleString() : '—'}</td>
          </tr>
        {/each}
      </tbody>
    </Table>
  {/if}
</section>

{#if queues.length > 0}
  <section class="mt-6">
    <h2 class="mb-3 text-sm font-semibold">Queues</h2>
    <Table>
      <thead><tr><th>Queue</th><th>Workers</th><th>Pending</th><th>State</th></tr></thead>
      <tbody>
        {#each queues as queue (queue.name ?? queue.id)}
          <tr><td class="font-medium">{queue.name ?? queue.id ?? '—'}</td><td>{queue.workers ?? '—'}</td><td>{queue.pending_jobs ?? queue.pending ?? '—'}</td><td>{queue.state ?? '—'}</td></tr>
        {/each}
      </tbody>
    </Table>
  </section>
{/if}

<section class="mt-6">
  <h2 class="mb-3 text-sm font-semibold">Scheduling preview</h2>
  <Card class="p-5">
    <p class="mb-4 text-sm text-muted-foreground">Same policy function as the scheduler. Produces a decision and exact rejection reason without reserving a worker.</p>
    <div class="grid gap-3 sm:grid-cols-4">
      <Input label="VRAM GB" type="number" bind:value={vram_gb_required} />
      <Select label="Needs BF16" bind:value={needs_bf16} options={[{ value: 'false', label: 'No' }, { value: 'true', label: 'Yes' }]} />
      <Select label="Trust profile" bind:value={trust_profile} options={[
        { value: 'TRUSTED_SMOKE', label: 'TRUSTED_SMOKE' },
        { value: 'REVIEWED_RESEARCH', label: 'REVIEWED_RESEARCH' },
        { value: 'DEDICATED_SECURE', label: 'DEDICATED_SECURE' },
      ]} />
      <Input label="Priority" type="number" bind:value={priority} />
    </div>
    <div class="mt-4 flex items-center gap-3">
      <Button disabled={simulateMutation.isPending} onclick={() => simulateMutation.mutate()}>{simulateMutation.isPending ? 'Checking…' : 'Preview scheduling'}</Button>
      {#if simulateMutation.isError}<span class="text-xs text-destructive">{String(simulateMutation.error)}</span>{/if}
    </div>
    {#if simulateMutation.data}
      <pre class="mt-4 max-h-64 overflow-auto rounded-md bg-muted p-3 text-xs">{JSON.stringify(simulateMutation.data, null, 2)}</pre>
    {/if}
  </Card>
</section>
