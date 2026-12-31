<!-- File: src/routes/(dashboard)/settings/+page.svelte
 * Purpose: Versioned operational settings — list, JSON editor, diff view, rollback with confirmation.
 * Backlinks: /api/v1/config, /api/v1/config/[key]/revisions, /api/v1/config/[key]/rollback
 * Last: 2025-12-30 -->
<script lang="ts">
  import { createMutation, createQuery, useQueryClient } from '@tanstack/svelte-query';
  import { api, asArray } from '$lib/api';
  import PageHeader from '$lib/components/aspa/page-header.svelte';
  import Card from '$lib/components/ui/card.svelte';
  import Table from '$lib/components/ui/table.svelte';
  import Badge from '$lib/components/ui/badge.svelte';
  import Button from '$lib/components/ui/button.svelte';
  import Dialog from '$lib/components/ui/dialog.svelte';
  import Empty from '$lib/components/ui/empty.svelte';
  import { toast } from '$lib/components/ui/toast.svelte';

  const queryClient = useQueryClient();
  const configQuery = createQuery(() => ({
    queryKey: ['config'],
    queryFn: () => api('/api/v1/config'),
  }));
  const revisions = $derived(asArray<Record<string, any>>(configQuery.data, 'revisions', 'configs', 'items'));

  let selected = $state<Record<string, any> | null>(null);
  let draft = $state('{}');
  let rollbackTarget = $state<Record<string, any> | null>(null);
  let confirmCritical = $state(false);

  const saveMutation = createMutation(() => ({
    mutationFn: ({ key, value }: { key: string; value: unknown }) =>
      api(`/api/v1/config/${encodeURIComponent(key)}`, {
        method: 'PUT',
        body: JSON.stringify({ value, ...(confirmCritical ? { confirm: true } : {}) }),
      }),
    onSuccess: () => {
      toast('Configuration saved as new revision', 'success');
      confirmCritical = false;
      queryClient.invalidateQueries({ queryKey: ['config'] });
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
    },
    onError: (err) => toast(`Rollback failed: ${String(err)}`, 'error'),
  }));

  function edit(item: Record<string, any>) {
    selected = item;
    draft = JSON.stringify(item.value ?? item.config ?? {}, null, 2);
  }
  function save() {
    if (!selected) return;
    let parsed: unknown;
    try { parsed = JSON.parse(draft); } catch { toast('Value must be valid JSON', 'error'); return; }
    const key = String(selected.key ?? selected.config_key ?? '');
    saveMutation.mutate({ key, value: parsed });
  }
</script>

<PageHeader title="Settings" description="Operational configuration lives in PostgreSQL as versioned revisions; author and UTC time are recorded." />

{#if configQuery.isError}
  <div class="mb-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">Failed to load config: {String(configQuery.error)}</div>
{/if}

{#if configQuery.isPending}
  <div class="h-40 animate-pulse rounded-lg border bg-muted/40"></div>
{:else if revisions.length === 0}
  <Empty title="No configuration revisions" description="Defaults are active until a first revision is written." />
{:else}
  <Table>
    <thead><tr><th>Key</th><th>Version</th><th>Value</th><th>Applied by</th><th>Applied at</th><th></th></tr></thead>
    <tbody>
      {#each revisions as item (item.id ?? item.version ?? item.config_key)}
        {@const key = String(item.key ?? item.config_key ?? '')}
        <tr>
          <td class="font-mono text-xs">{key}</td>
          <td><Badge tone="muted">v{item.version ?? '—'}</Badge></td>
          <td class="max-w-64 truncate font-mono text-xs">{JSON.stringify(item.value ?? item.config ?? {})}</td>
          <td class="text-xs">{item.applied_by ?? item.author ?? '—'}</td>
          <td class="whitespace-nowrap text-xs text-muted-foreground">{item.applied_at ? new Date(item.applied_at).toLocaleString() : '—'}</td>
          <td class="flex justify-end gap-1">
            <Button variant="ghost" size="sm" onclick={() => edit(item)}>Edit</Button>
            <Button variant="ghost" size="sm" onclick={() => (rollbackTarget = item)}>History / rollback</Button>
          </td>
        </tr>
      {/each}
    </tbody>
  </Table>
{/if}

<Dialog open={selected !== null} onclose={() => { selected = null; confirmCritical = false; }} title={`Edit ${selected?.key ?? selected?.config_key ?? ''}`}>
  <textarea bind:value={draft} rows="14" class="w-full rounded-md border border-input bg-background p-3 font-mono text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"></textarea>
  <label class="mt-3 flex items-center gap-2 text-xs">
    <input type="checkbox" bind:checked={confirmCritical} /> This is a critical change; record explicit confirmation.
  </label>
  {#snippet footer()}
    <Button variant="outline" onclick={() => { selected = null; confirmCritical = false; }}>Cancel</Button>
    <Button disabled={saveMutation.isPending} onclick={save}>{saveMutation.isPending ? 'Saving…' : 'Save revision'}</Button>
  {/snippet}
</Dialog>

<Dialog open={rollbackTarget !== null} onclose={() => (rollbackTarget = null)} title="Confirm rollback">
  <p>Roll back <strong class="font-mono">{rollbackTarget?.key ?? rollbackTarget?.config_key}</strong> to version <strong>{rollbackTarget?.version}</strong>?</p>
  <pre class="mt-3 max-h-52 overflow-auto rounded-md bg-muted p-2 text-xs">{JSON.stringify(rollbackTarget?.value ?? rollbackTarget?.config ?? {}, null, 2)}</pre>
  {#snippet footer()}
    <Button variant="outline" onclick={() => (rollbackTarget = null)}>Cancel</Button>
    <Button variant="destructive" disabled={rollbackMutation.isPending} onclick={() => rollbackTarget && rollbackMutation.mutate({ key: String(rollbackTarget.key ?? rollbackTarget.config_key), version: String(rollbackTarget.version) })}>
      {rollbackMutation.isPending ? 'Rolling back…' : 'Roll back'}
    </Button>
  {/snippet}
</Dialog>
