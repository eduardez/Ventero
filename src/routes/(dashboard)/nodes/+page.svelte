<!-- File: src/routes/(dashboard)/nodes/+page.svelte
 * Purpose: Nodes — Maritornes enrollment/inventory view: local state,
 *          unavailability reason, last contact, certificate and revocation.
 *          Missing data renders as "unknown", never invented.
 * Backlinks: /api/v1/nodes
 -->
<script lang="ts">
  import { createMutation, createQuery, useQueryClient } from '@tanstack/svelte-query';
  import { api, asArray } from '$lib/api';
  import PageHeader from '$lib/components/aspa/page-header.svelte';
  import Table from '$lib/components/ui/table.svelte';
  import Badge from '$lib/components/ui/badge.svelte';
  import Button from '$lib/components/ui/button.svelte';
  import Empty from '$lib/components/ui/empty.svelte';
  import StatusPill from '$lib/components/ui/status-pill.svelte';
  import { toast } from '$lib/components/ui/toast.svelte';

  const qc = useQueryClient();
  const revoke = createMutation(() => ({
    mutationFn: (id: string) => api(`/api/v1/nodes/${encodeURIComponent(id)}/revoke`, { method: 'POST' }),
    onSuccess: () => {
      toast('Node certificates revoked', 'success');
      qc.invalidateQueries({ queryKey: ['nodes'] });
    },
    onError: (err) => toast(`Revoke failed: ${String(err)}`, 'error'),
  }));

  const nodesQuery = createQuery(() => ({
    queryKey: ['nodes'],
    queryFn: () => api('/api/v1/nodes'),
    refetchInterval: 10_000,
  }));
  const nodes = $derived(asArray<Record<string, any>>(nodesQuery.data, 'nodes', 'items'));

  type NodeRow = Record<string, any>;

  function unknown(v: unknown): string {
    return v === null || v === undefined || v === '' ? 'unknown' : String(v);
  }

  function reason(row: NodeRow): string {
    if (row.state === 'AVAILABLE' && row.local_state === 'AVAILABLE') return 'available';
    if (row.local_state) return `local: ${row.local_state}`;
    if (row.certificate?.status === 'revoked') return 'certificate revoked';
    if (row.certificate?.status === 'expired') return 'certificate expired';
    if (!row.last_heartbeat_at) return 'no heartbeat';
    return unknown(row.state);
  }

  function lastContact(row: NodeRow): string {
    if (!row.last_heartbeat_at) return 'unknown';
    const d = new Date(row.last_heartbeat_at);
    return Number.isNaN(d.getTime()) ? 'unknown' : d.toLocaleString();
  }

  function certLabel(row: NodeRow): string {
    const cert = row.certificate;
    if (!cert) return 'unknown';
    const fp = String(cert.fingerprint ?? '').slice(0, 16);
    if (cert.revoked_at) return `revoked ${new Date(cert.revoked_at).toLocaleString()} · ${fp}`;
    if (cert.status === 'expired') return `expired ${new Date(cert.expires_at).toLocaleDateString()} · ${fp}`;
    return `valid until ${new Date(cert.expires_at).toLocaleDateString()} · ${fp}`;
  }
</script>

<PageHeader title="Nodes">
  {#snippet meta()}
    <span>Maritornes nodes: enrollment, heartbeat and certificate state.</span>
    <span>{nodes.length} nodes</span>
  {/snippet}
  {#snippet actions()}
    <Button variant="outline" size="sm" onclick={() => nodesQuery.refetch()}>Refresh</Button>
  {/snippet}
</PageHeader>

{#if nodesQuery.isError}
  <div class="banner banner--danger" role="alert">Failed to load nodes: {String(nodesQuery.error)}</div>
{/if}

{#if nodesQuery.isPending}
  <div class="surface-card h-40 animate-pulse"></div>
{:else if nodes.length === 0}
  <Empty title="No nodes" description="No Maritornes node has enrolled yet." icon="workers" />
{:else}
  <Table>
    <thead>
      <tr>
        <th>Node</th>
        <th>State</th>
        <th>Local state</th>
        <th>Unavailable reason</th>
        <th>Last contact</th>
        <th>Certificate</th>
        <th>Enrolled</th>
        <th></th>
      </tr>
    </thead>
    <tbody>
      {#each nodes as node (node.id)}
        <tr>
          <td class="font-medium">{unknown(node.name)}</td>
          <td><StatusPill state={String(node.state ?? 'UNKNOWN')} /></td>
          <td class="font-mono text-xs">{unknown(node.local_state)}</td>
          <td class="text-xs text-muted-foreground">{reason(node)}</td>
          <td class="tabular-nums text-xs">{lastContact(node)}</td>
          <td class="font-mono text-xs">
            <Badge tone={node.certificate?.status === 'valid' ? 'success' : node.certificate ? 'danger' : 'muted'}>
              {certLabel(node)}
            </Badge>
          </td>
          <td class="tabular-nums text-xs">{node.enrolled_at ? new Date(node.enrolled_at).toLocaleString() : 'unknown'}</td>
          <td class="text-right">
            <Button size="sm" variant="outline" disabled={revoke.isPending || !node.credential_count} onclick={() => { if (confirm(`Revoke all active certificates for ${node.name}?`)) revoke.mutate(String(node.id)); }}>Revoke certs</Button>
          </td>
        </tr>
      {/each}
    </tbody>
  </Table>
{/if}
