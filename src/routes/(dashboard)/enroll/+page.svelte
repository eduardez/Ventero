<!-- File: src/routes/(dashboard)/enroll/+page.svelte
 * Purpose: Node enrollment — contributors enter the enrollment code (printed by
 *          `maritornes enroll`), confirm GPUs/schedule; admins approve/reject
 *          pending sessions.
 * Backlinks: /api/v1/enroll/sessions
 -->
<script lang="ts">
  import { createQuery, createMutation, useQueryClient } from '@tanstack/svelte-query';
  import { api, asArray } from '$lib/api';
  import PageHeader from '$lib/components/aspa/page-header.svelte';
  import Table from '$lib/components/ui/table.svelte';
  import Badge from '$lib/components/ui/badge.svelte';
  import Button from '$lib/components/ui/button.svelte';
  import Empty from '$lib/components/ui/empty.svelte';

  const sessionsQuery = createQuery(() => ({
    queryKey: ['enroll-sessions'],
    queryFn: () => api('/api/v1/enroll/sessions'),
    refetchInterval: 10_000,
  }));
  const sessions = $derived(asArray<Record<string, any>>(sessionsQuery.data, 'enrollments', 'items'));
  const qc = useQueryClient();

  const approve = createMutation(() => ({
    mutationFn: (code: string) =>
      api(`/api/v1/enroll/sessions/${encodeURIComponent(code)}/approve`, {
        method: 'POST',
        body: JSON.stringify({ trust_profile: 'TRUSTED_SMOKE' }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['enroll-sessions'] }),
  }));
  const reject = createMutation(() => ({
    mutationFn: (code: string) =>
      api(`/api/v1/enroll/sessions/${encodeURIComponent(code)}/reject`, { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['enroll-sessions'] }),
  }));

  function remaining(expires: string): string {
    const ms = new Date(expires).getTime() - Date.now();
    if (!Number.isFinite(ms) || ms <= 0) return 'expired';
    const s = Math.floor(ms / 1000);
    return `${Math.floor(s / 60)}m ${s % 60}s`;
  }
</script>

<PageHeader title="Enroll">
  {#snippet meta()}
    <span>Pending Maritornes node enrollments. Run <code>maritornes enroll</code> on the node, then approve its code.</span>
    <span>{sessions.length} pending</span>
  {/snippet}
  {#snippet actions()}
    <Button variant="outline" size="sm" onclick={() => sessionsQuery.refetch()}>Refresh</Button>
  {/snippet}
</PageHeader>

{#if sessionsQuery.isError}
  <div class="banner banner--danger" role="alert">Failed to load enrollments: {String(sessionsQuery.error)}</div>
{/if}

{#if sessionsQuery.isPending}
  <div class="surface-card h-40 animate-pulse"></div>
{:else if sessions.length === 0}
  <Empty title="No pending enrollments" description="Enrollment codes appear here until approved or expired." icon="workers" />
{:else}
  <Table>
    <thead>
      <tr>
        <th>Code</th>
        <th>Hostname</th>
        <th>GPUs</th>
        <th>Key fingerprint</th>
        <th>Expires</th>
        <th></th>
      </tr>
    </thead>
    <tbody>
      {#each sessions as s (s.code)}
        <tr>
          <td class="font-mono text-xs">{s.code}</td>
          <td class="font-medium">{s.hostname ?? 'unknown'}</td>
          <td class="tabular-nums">{s.gpu_count ?? 0}</td>
          <td class="font-mono text-xs">{s.key_fingerprint ?? 'unknown'}</td>
          <td class="tabular-nums text-xs"><Badge tone="muted">{remaining(s.expires_at)}</Badge></td>
          <td class="flex gap-2">
            <Button size="sm" onclick={() => approve.mutate(s.code)} disabled={approve.isPending}>Approve</Button>
            <Button size="sm" variant="outline" onclick={() => reject.mutate(s.code)} disabled={reject.isPending}>Reject</Button>
          </td>
        </tr>
      {/each}
    </tbody>
  </Table>
{/if}
