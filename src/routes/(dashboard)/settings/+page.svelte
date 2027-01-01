<!-- File: src/routes/(dashboard)/settings/+page.svelte
 * Purpose: Versioned operational settings — list, JSON editor, revision history and rollback with confirmation.
 * Backlinks: /api/v1/config, /api/v1/config/[key], /api/v1/config/[key]/rollback
 -->
<script lang="ts">
  import { createMutation, createQuery, useQueryClient } from '@tanstack/svelte-query';
  import { api, asArray } from '$lib/api';
  import PageHeader from '$lib/components/aspa/page-header.svelte';
  import Table from '$lib/components/ui/table.svelte';
  import Badge from '$lib/components/ui/badge.svelte';
  import Button from '$lib/components/ui/button.svelte';
  import Dialog from '$lib/components/ui/dialog.svelte';
  import Empty from '$lib/components/ui/empty.svelte';
  import { toast } from '$lib/components/ui/toast.svelte';

  const CRITICAL_KEYS = ['security.trust_placement', 'quota.defaults', 'scheduler.policy'];

  const queryClient = useQueryClient();
  const configQuery = createQuery(() => ({
    queryKey: ['config'],
    queryFn: () => api('/api/v1/config'),
  }));
  const revisions = $derived(asArray<Record<string, any>>(configQuery.data, 'revisions', 'configs', 'items'));

  let selected = $state<Record<string, any> | null>(null);
  let draft = $state('{}');
  let historyKey = $state<string | null>(null);
  let rollbackTarget = $state<Record<string, any> | null>(null);
  let confirmCritical = $state(false);

  const historyQuery = createQuery(() => ({
    queryKey: ['config-history', historyKey],
    queryFn: () => api<Record<string, any>>(`/api/v1/config/${encodeURIComponent(historyKey!)}`),
    enabled: historyKey !== null,
  }));
  const history = $derived(asArray<Record<string, any>>(historyQuery.data, 'revisions', 'history'));

  const keyOf = (item: Record<string, any>) => String(item.key ?? item.config_key ?? '');
  const isCritical = $derived(selected !== null && CRITICAL_KEYS.includes(keyOf(selected)));

  const saveMutation = createMutation(() => ({
    mutationFn: ({ key, value }: { key: string; value: unknown }) =>
      api(`/api/v1/config/${encodeURIComponent(key)}`, {
        method: 'PUT',
        body: JSON.stringify({ value, ...(confirmCritical ? { confirm: true } : {}) }),
      }),
    onSuccess: () => {
      toast('Configuration saved as new revision', 'success');
      confirmCritical = false;
      selected = null;
      queryClient.invalidateQueries({ queryKey: ['config'] });
      queryClient.invalidateQueries({ queryKey: ['config-history'] });
    },
    onError: (err) => toast(`Save failed: ${String(err)}`, 'error'),
  }));

  const rollbackMutation = createMutation(() => ({
    mutationFn: ({ key, version }: { key: string; version: string }) =>
      api(`/api/v1/config/${encodeURIComponent(key)}/rollback`, { method: 'POST', body: JSON.stringify({ version }) }),
    onSuccess: () => {
      toast('Rolled back configuration', 'success');
      rollbackTarget = null;
      queryClient.invalidateQueries({ queryKey: ['config'] });
      queryClient.invalidateQueries({ queryKey: ['config-history'] });
    },
    onError: (err) => toast(`Rollback failed: ${String(err)}`, 'error'),
  }));

  function edit(item: Record<string, any>) {
    selected = item;
    confirmCritical = false;
    draft = JSON.stringify(item.value ?? item.config ?? {}, null, 2);
  }
  function save() {
    if (!selected) return;
    let parsed: unknown;
    try { parsed = JSON.parse(draft); } catch { toast('Value must be valid JSON', 'error'); return; }
    saveMutation.mutate({ key: keyOf(selected), value: parsed });
  }
</script>

<PageHeader title="Settings">
  {#snippet meta()}
    <span>Operational configuration lives in PostgreSQL as versioned revisions; author and UTC time are recorded.</span>
    <span>{revisions.length} keys</span>
  {/snippet}
</PageHeader>

{#if configQuery.isError}
  <div class="banner banner--danger" role="alert">Failed to load config: {String(configQuery.error)}</div>
{/if}

{#if configQuery.isPending}
  <div class="surface-card h-40 animate-pulse"></div>
{:else if revisions.length === 0}
  <div class="surface-card">
    <Empty title="No configuration revisions" description="Defaults are active until a first revision is written." icon="settings" />
  </div>
{:else}
  <Table>
    <thead><tr><th>Key</th><th>Version</th><th>Value</th><th>Applied by</th><th>Applied at</th><th></th></tr></thead>
    <tbody>
      {#each revisions as item (item.id ?? item.version ?? item.config_key)}
        <tr>
          <td class="font-mono text-xs">{keyOf(item)}</td>
          <td><Badge tone="muted">v{item.version ?? '—'}</Badge></td>
          <td class="max-w-64 truncate font-mono text-xs text-muted-foreground">{JSON.stringify(item.value ?? item.config ?? {})}</td>
          <td class="text-xs">{item.applied_by ?? item.author ?? '—'}</td>
          <td class="whitespace-nowrap text-xs text-muted-foreground">{item.applied_at ? new Date(item.applied_at).toLocaleString() : '—'}</td>
          <td class="flex justify-end gap-1">
            <Button variant="ghost" size="sm" onclick={() => edit(item)}>Edit</Button>
            <Button variant="ghost" size="sm" onclick={() => (historyKey = keyOf(item))}>History / rollback</Button>
          </td>
        </tr>
      {/each}
    </tbody>
  </Table>
{/if}

<Dialog open={selected !== null} onclose={() => { selected = null; confirmCritical = false; }} title={`Edit ${selected ? keyOf(selected) : ''}`}>
  <textarea bind:value={draft} rows="14" class="w-full rounded-control border border-input bg-background p-3 font-mono text-xs focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 "></textarea>
  <label class="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
    <input type="checkbox" class="h-4 w-4 rounded border-input accent-[var(--primary)] focus-visible:ring-2 focus-visible:ring-primary/30" bind:checked={confirmCritical} />
    {#if isCritical}This is a critical key; explicit confirmation is required.{:else}Record explicit confirmation for this change.{/if}
  </label>
  {#snippet footer()}
    <Button variant="outline" onclick={() => { selected = null; confirmCritical = false; }}>Cancel</Button>
    <Button disabled={saveMutation.isPending || (isCritical && !confirmCritical)} onclick={save}>{saveMutation.isPending ? 'Saving…' : 'Save revision'}</Button>
  {/snippet}
</Dialog>

<Dialog open={historyKey !== null} onclose={() => { historyKey = null; rollbackTarget = null; }} title={`History — ${historyKey ?? ''}`}>
  {#if historyQuery.isPending}
    <div class="h-24 animate-pulse rounded-[0.625rem] bg-foreground/[0.06]"></div>
  {:else if historyQuery.isError}
    <p class="banner banner--danger text-xs">Failed to load history: {String(historyQuery.error)}</p>
  {:else if history.length === 0}
    <p class="text-sm text-muted-foreground">No revisions recorded yet.</p>
  {:else}
    <ul class="max-h-72 space-y-2 overflow-auto">
      {#each history as rev (rev.id ?? rev.version)}
        <li class="flex items-start justify-between gap-3 rounded-[0.625rem] border border-foreground/10 p-3">
          <div class="min-w-0">
            <div class="flex items-center gap-2 text-xs"><Badge tone="muted">v{rev.version}</Badge><span class="text-muted-foreground">{rev.applied_by ?? '—'} · {rev.applied_at ? new Date(rev.applied_at).toLocaleString() : '—'}</span></div>
            <pre class="mt-1 max-h-20 overflow-auto font-mono text-[11px] text-muted-foreground">{JSON.stringify(rev.value, null, 2)}</pre>
          </div>
          <Button size="sm" variant="outline" onclick={() => (rollbackTarget = rev)}>Roll back</Button>
        </li>
      {/each}
    </ul>
  {/if}
  {#snippet footer()}
    <Button variant="outline" onclick={() => { historyKey = null; rollbackTarget = null; }}>Close</Button>
  {/snippet}
</Dialog>

<Dialog open={rollbackTarget !== null} onclose={() => (rollbackTarget = null)} title="Confirm rollback">
  <p>Roll back <strong class="font-mono">{historyKey}</strong> to version <strong>{rollbackTarget?.version}</strong>? This appends a new revision copying the historical value.</p>
  <pre class="mt-3 max-h-52 overflow-auto rounded-[0.625rem] bg-foreground/[0.06] p-2 font-mono text-xs">{JSON.stringify(rollbackTarget?.value ?? {}, null, 2)}</pre>
  {#snippet footer()}
    <Button variant="outline" onclick={() => (rollbackTarget = null)}>Cancel</Button>
    <Button variant="destructive" disabled={rollbackMutation.isPending} onclick={() => rollbackTarget && historyKey && rollbackMutation.mutate({ key: historyKey, version: String(rollbackTarget.version) })}>
      {rollbackMutation.isPending ? 'Rolling back…' : 'Roll back'}
    </Button>
  {/snippet}
</Dialog>
