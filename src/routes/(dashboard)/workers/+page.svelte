<!-- File: src/routes/(dashboard)/workers/+page.svelte
 * Purpose: GPU Pool & Workers — filters, table, detail tabs and lifecycle actions.
 * Backlinks: /api/v1/workers, /api/v1/workers/[id]/*
 -->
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
  const workersQuery = createQuery(() => ({
    queryKey: ['workers'],
    queryFn: () => api('/api/v1/workers'),
    refetchInterval: 10_000,
  }));
  const workers = $derived(asArray<Record<string, any>>(workersQuery.data, 'workers', 'items'));
  let search = $state('');
  let stateFilter = $state('all');
  let selected = $state<Record<string, any> | null>(null);
  let activeTab = $state('overview');
  let confirmAction = $state<'pause' | 'resume' | 'drain' | 'quarantine' | 'approve' | null>(null);

  const filtered = $derived(
    workers.filter((w) => {
      const text = `${w.name ?? ''} ${w.id ?? ''} ${w.gpu_type ?? w.gpu ?? ''}`.toLowerCase();
      return text.includes(search.toLowerCase()) && (stateFilter === 'all' || String(w.state ?? w.status) === stateFilter);
    })
  );

  const actionMutation = createMutation(() => ({
    mutationFn: ({ id, action }: { id: string; action: string }) =>
      api(`/api/v1/workers/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: '{}' }),
    onSuccess: (_data, vars) => {
      toast(`Worker ${vars.action} requested`, 'success');
      confirmAction = null;
      queryClient.invalidateQueries({ queryKey: ['workers'] });
    },
    onError: (err) => toast(`Action failed: ${String(err)}`, 'error'),
  }));

  function workerId(w: Record<string, any>): string {
    return String(w.id ?? w.worker_id ?? w.name ?? '');
  }
  function runAction() {
    if (!selected || !confirmAction) return;
    actionMutation.mutate({ id: workerId(selected!), action: confirmAction });
  }
  const states = $derived(['all', ...new Set(workers.map((w) => String(w.state ?? w.status ?? 'UNKNOWN')))]);
</script>

<PageHeader title="GPU Pool & Workers">
  {#snippet meta()}
    <span>Policy changes are Gateway-side; host actions stay explicit.</span>
    <span>{filtered.length} / {workers.length} workers</span>
  {/snippet}
  {#snippet actions()}
    <Button variant="outline" size="sm" onclick={() => workersQuery.refetch()}>Refresh</Button>
  {/snippet}
</PageHeader>

<div class="grid gap-3 sm:grid-cols-3">
  <Input label="Search" placeholder="Name, ID or GPU…" bind:value={search} />
  <Select label="State" bind:value={stateFilter} options={states.map((s) => ({ value: s, label: s }))} />
  <div class="flex items-end pb-1">
    <Badge tone="muted">{filtered.length} / {workers.length} workers</Badge>
  </div>
</div>

{#if workersQuery.isError}
  <div class="banner banner--danger" role="alert">Failed to load workers: {String(workersQuery.error)}</div>
{/if}

{#if workersQuery.isPending}
  <div class="surface-card h-40 animate-pulse"></div>
{:else if filtered.length === 0}
  <Empty title="No workers found" description="Adjust filters or wait for worker discovery." icon="workers" />
{:else}
  <Table>
    <thead>
      <tr><th>Worker</th><th>GPU</th><th>VRAM</th><th>State</th><th>Trust</th><th>Capabilities</th><th></th></tr>
    </thead>
    <tbody>
      {#each filtered as worker (workerId(worker))}
        <tr>
          <td class="font-medium">{worker.name ?? workerId(worker)}</td>
          <td>{worker.gpu_type ?? worker.gpu ?? '—'}</td>
          <td class="tabular-nums">{worker.gpu_memory_gb ?? worker.vram_gb ?? '—'} GB</td>
          <td><StatusPill state={String(worker.state ?? worker.status ?? 'UNKNOWN')} /></td>
          <td class="font-mono text-xs">{worker.trust_profile ?? (worker.is_trusted_smoke ? 'TRUSTED_SMOKE' : '—')}</td>
          <td class="max-w-56 truncate text-xs text-muted-foreground">{(worker.capabilities ?? worker.capability ?? []).join?.(', ') ?? '—'}</td>
          <td class="text-right"><Button variant="ghost" size="sm" onclick={() => { selected = worker; activeTab = 'overview'; }}>Inspect</Button></td>
        </tr>
      {/each}
    </tbody>
  </Table>
{/if}

<Dialog open={selected !== null} onclose={() => (selected = null)} title={`Worker ${selected ? workerId(selected!) : ''}`}>
  {#if selected}
    <Tabs bind:value={activeTab} items={[
      { value: 'overview', label: 'Overview' },
      { value: 'hardware', label: 'Hardware' },
      { value: 'security', label: 'Security' },
      { value: 'events', label: 'Events' },
    ]}>
      {#snippet children(tab)}
        {#if tab === 'overview'}
          <dl class="space-y-2 text-sm">
            <div class="flex items-center justify-between"><dt class="text-muted-foreground">State</dt><dd><StatusPill state={String(selected!.state ?? selected!.status ?? 'UNKNOWN')} /></dd></div>
            <div class="flex items-center justify-between"><dt class="text-muted-foreground">Trust profile</dt><dd class="font-mono text-xs">{selected!.trust_profile ?? '—'}</dd></div>
            <div class="flex items-center justify-between"><dt class="text-muted-foreground">Queue</dt><dd>{selected!.queue ?? selected!.queue_name ?? '—'}</dd></div>
            <div class="flex items-center justify-between"><dt class="text-muted-foreground">Current job</dt><dd class="font-mono text-xs">{selected!.current_job_id ?? '—'}</dd></div>
          </dl>
        {:else if tab === 'hardware'}
          <dl class="space-y-2 text-sm">
            <div class="flex items-center justify-between"><dt class="text-muted-foreground">GPU</dt><dd>{selected!.gpu_type ?? selected!.gpu ?? '—'}</dd></div>
            <div class="flex items-center justify-between"><dt class="text-muted-foreground">VRAM</dt><dd class="tabular-nums">{selected!.gpu_memory_gb ?? selected!.vram_gb ?? '—'} GB</dd></div>
            <div class="flex items-center justify-between"><dt class="text-muted-foreground">BF16</dt><dd>{selected!.capabilities?.includes?.('bf16') ?? selected!.bf16 ? 'Yes' : 'No'}</dd></div>
          </dl>
        {:else if tab === 'security'}
          <dl class="space-y-2 text-sm">
            <div class="flex items-center justify-between"><dt class="text-muted-foreground">Trusted smoke</dt><dd>{selected!.is_trusted_smoke ? 'Yes' : 'No'}</dd></div>
            <div class="flex items-center justify-between"><dt class="text-muted-foreground">Quarantined</dt><dd>{selected!.state === 'QUARANTINED' ? 'Yes' : 'No'}</dd></div>
          </dl>
          <p class="mt-3 text-xs text-muted-foreground">Worker without required isolation controls never receives incompatible trust profiles.</p>
        {:else}
          <pre class="max-h-64 overflow-auto rounded-[0.625rem] bg-foreground/[0.06] p-3 font-mono text-xs">{JSON.stringify(selected!.events ?? selected!.recent_events ?? [], null, 2)}</pre>
        {/if}
      {/snippet}
    </Tabs>
    <div class="mt-4 flex flex-wrap gap-2 border-t border-foreground/10 pt-4">
      <Button size="sm" variant="outline" onclick={() => (confirmAction = 'pause')}>Pause</Button>
      <Button size="sm" variant="outline" onclick={() => (confirmAction = 'resume')}>Resume</Button>
      <Button size="sm" variant="outline" onclick={() => (confirmAction = 'drain')}>Drain</Button>
      <Button size="sm" variant="outline" onclick={() => (confirmAction = 'approve')}>Approve</Button>
      <Button size="sm" variant="destructive" onclick={() => (confirmAction = 'quarantine')}>Quarantine</Button>
    </div>
  {/if}
</Dialog>

<Dialog open={confirmAction !== null} onclose={() => (confirmAction = null)} title="Confirm worker action">
  <p>Apply <strong>{confirmAction}</strong> to <strong>{selected ? workerId(selected!) : ''}</strong>? This changes scheduling eligibility.</p>
  {#snippet footer()}
    <Button variant="outline" onclick={() => (confirmAction = null)}>Cancel</Button>
    <Button variant={confirmAction === 'quarantine' ? 'destructive' : 'default'} disabled={actionMutation.isPending} onclick={runAction}>{actionMutation.isPending ? 'Applying…' : 'Confirm'}</Button>
  {/snippet}
</Dialog>
