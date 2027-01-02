<!-- File: src/routes/(dashboard)/queues/+page.svelte
 * Purpose: Queues & Scheduler — queue state, active reservations, last reconciliation, scheduling preview.
 * Backlinks: /api/v1/queue, /api/v1/scheduling/simulate
 -->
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
  import Stat from '$lib/components/ui/stat.svelte';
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
    queryClient.invalidateQueries({ queryKey: ['queues-catalog'] });
    toast('Queue state refreshed', 'info');
  }

  interface QueuePolicy {
    queue_name: string;
    enabled: boolean;
    description: string;
    hardware_requirements: Record<string, unknown>;
    project_bindings: Array<{ project: string; roles: string[] }>;
    present_in_catalog: boolean;
    stale_at: string | null;
    state: 'CONNECTED' | 'STALE' | 'DISABLED';
    workers_total: number;
    workers_available: number;
    gpu_devices: number;
    gpu_total_gb: number;
    pending_tasks: number | null;
  }

  const catalogQuery = createQuery(() => ({
    queryKey: ['queues-catalog'],
    queryFn: () => api<{ queues: QueuePolicy[] }>('/api/v1/queues'),
    refetchInterval: 15_000,
  }));
  const catalogQueues = $derived(asArray<QueuePolicy>(catalogQuery.data, 'queues'));

  const bindingMutation = createMutation(() => ({
    mutationFn: ({ name, body }: { name: string; body: Record<string, unknown> }) =>
      api(`/api/v1/queues/${encodeURIComponent(name)}`, { method: 'PUT', body: JSON.stringify(body) }),
    onSuccess: () => {
      toast('Queue policy updated', 'success');
      queryClient.invalidateQueries({ queryKey: ['queues-catalog'] });
    },
    onError: (err) => toast(`Queue policy update failed: ${String(err)}`, 'error'),
  }));

  let bindingDrafts = $state<Record<string, string>>({});
  function bindingsJson(item: QueuePolicy): string {
    return bindingDrafts[item.queue_name] ?? JSON.stringify(item.project_bindings ?? []);
  }
  function saveBindings(item: QueuePolicy) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(bindingsJson(item));
    } catch {
      toast('Bindings must be valid JSON: [{ project, roles: [...] }]', 'error');
      return;
    }
    bindingMutation.mutate({ name: item.queue_name, body: { project_bindings: parsed } });
  }
  function toggleEnabled(item: QueuePolicy) {
    bindingMutation.mutate({ name: item.queue_name, body: { enabled: !item.enabled } });
  }
</script>

<PageHeader title="Queues &amp; Scheduler">
  {#snippet meta()}
    <span>Scheduler state, reservations with expiry, deterministic dry-run preview.</span>
  {/snippet}
  {#snippet actions()}<Button variant="outline" size="sm" onclick={reconcile}>Refresh</Button>{/snippet}
</PageHeader>

{#if queueQuery.isError}
  <div class="banner banner--danger" role="alert">Failed to load queue: {String(queueQuery.error)}</div>
{/if}

<div class="grid gap-4 sm:grid-cols-3">
  <Stat label="Active reservations" value={reservations.length} />
  <Stat label="Queues" value={queues.length} />
  <Stat label="Last reconciliation" value={queueData.last_reconciled_at ?? queueData.last_reconciliation ?? '—'} />
</div>

<section>
  <h2 class="mb-3 font-display text-sm font-semibold">Resource reservations</h2>
  {#if reservations.length === 0}
    <div class="surface-card">
      <Empty title="No active reservations" description="Reservations appear when the scheduler claims a worker for an approved job." icon="queues" />
    </div>
  {:else}
    <Table>
      <thead><tr><th>Job</th><th>Worker</th><th>Active</th><th>Expires</th><th>Created</th></tr></thead>
      <tbody>
        {#each reservations as reservation (reservation.id ?? `${reservation.job_id}-${reservation.worker_id}`)}
          <tr>
            <td class="font-mono text-xs">{reservation.job_id ?? reservation.job ?? '—'}</td>
            <td>{reservation.worker_id ?? reservation.worker ?? '—'}</td>
            <td><Badge tone={reservation.active === false ? 'muted' : 'success'} dot>{reservation.active === false ? 'inactive' : 'active'}</Badge></td>
            <td class="text-xs text-muted-foreground">{reservation.expires_at ? new Date(reservation.expires_at).toLocaleString() : '—'}</td>
            <td class="text-xs text-muted-foreground">{reservation.created_at ? new Date(reservation.created_at).toLocaleString() : '—'}</td>
          </tr>
        {/each}
      </tbody>
    </Table>
  {/if}
</section>

<section>
  <h2 class="mb-3 font-display text-sm font-semibold">ClearML queue catalog</h2>
  <p class="mb-3 text-sm text-muted-foreground">Authorization metadata only. Ventero never creates, deletes or substitutes ClearML queues; ClearML remains the only scheduler and catalog source of truth.</p>
  {#if catalogQuery.isError}
    <div class="banner banner--danger" role="alert">Failed to load queue catalog: {String(catalogQuery.error)}</div>
  {:else if catalogQuery.isPending}
    <div class="surface-card h-32 animate-pulse"></div>
  {:else if catalogQueues.length === 0}
    <div class="surface-card">
      <Empty title="No queues in catalog" description="Queues appear after ClearML worker discovery sync; all new rows default disabled." icon="queues" />
    </div>
  {:else}
    <Table>
      <thead>
        <tr>
          <th>Queue</th>
          <th>State</th>
          <th>Description</th>
          <th>Hardware requirements</th>
          <th>Workers</th>
          <th>Pending</th>
          <th>GPU capacity (dedup)</th>
          <th>Project / role bindings (JSON)</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        {#each catalogQueues as item (item.queue_name)}
          <tr>
            <td class="font-mono text-xs">{item.queue_name}</td>
            <td>
              <Badge tone={item.state === 'CONNECTED' ? 'success' : item.state === 'STALE' ? 'warning' : 'muted'} dot>{item.state}</Badge>
            </td>
            <td class="text-xs">{item.description || '—'}</td>
            <td class="max-w-48 truncate font-mono text-xs text-muted-foreground">{JSON.stringify(item.hardware_requirements ?? {})}</td>
            <td class="tabular-nums text-xs">{item.workers_available}/{item.workers_total} available</td>
            <td class="tabular-nums text-xs">{item.pending_tasks ?? '—'}</td>
            <td class="tabular-nums text-xs">{item.gpu_devices} GPU · {item.gpu_total_gb} GB</td>
            <td>
              <Input
                label="Bindings JSON"
                bind:value={() => bindingDrafts[item.queue_name] ?? JSON.stringify(item.project_bindings ?? []), (v) => (bindingDrafts[item.queue_name] = v)}
              />
              <div class="mt-1 flex gap-1">
                <Button variant="ghost" size="sm" disabled={bindingMutation.isPending} onclick={() => saveBindings(item)}>Save bindings</Button>
              </div>
            </td>
            <td class="flex justify-end gap-1">
              <Button variant={item.enabled ? 'outline' : 'default'} size="sm" disabled={bindingMutation.isPending} onclick={() => toggleEnabled(item)}>
                {item.enabled ? 'Disable' : 'Enable'}
              </Button>
            </td>
          </tr>
        {/each}
      </tbody>
    </Table>
  {/if}
</section>

{#if queues.length > 0}
  <section>
    <h2 class="mb-3 font-display text-sm font-semibold">Queues</h2>
    <Table>
      <thead><tr><th>Queue</th><th>Workers</th><th>Pending</th><th>State</th></tr></thead>
      <tbody>
        {#each queues as queue (queue.name ?? queue.id)}
          <tr><td class="font-medium">{queue.name ?? queue.id ?? '—'}</td><td>{queue.workers ?? '—'}</td><td class="tabular-nums">{queue.pending_jobs ?? queue.pending ?? '—'}</td><td>{queue.state ?? '—'}</td></tr>
        {/each}
      </tbody>
    </Table>
  </section>
{/if}

<section>
  <h2 class="mb-3 font-display text-sm font-semibold">Scheduling preview</h2>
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
      <pre class="mt-4 max-h-64 overflow-auto rounded-[0.625rem] bg-foreground/[0.06] p-3 font-mono text-xs">{JSON.stringify(simulateMutation.data, null, 2)}</pre>
    {/if}
  </Card>
</section>
