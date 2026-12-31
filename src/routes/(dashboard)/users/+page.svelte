<!-- File: src/routes/(dashboard)/users/+page.svelte
 * Purpose: Users dashboard — Discord identities, roles, quotas and local suspension controls.
 * Backlinks: /api/v1/users, /api/v1/users/[id]/suspend
 * Last: 2025-12-30 -->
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

  const queryClient = useQueryClient();
  const usersQuery = createQuery(() => ({
    queryKey: ['users'],
    queryFn: () => api('/api/v1/users'),
  }));
  const users = $derived(asArray<Record<string, any>>(usersQuery.data, 'users', 'principals', 'items'));
  let target = $state<Record<string, any> | null>(null);
  let action = $state<'suspend' | 'restore'>('suspend');

  const mutation = createMutation(() => ({
    mutationFn: ({ id, kind }: { id: string; kind: 'suspend' | 'restore' }) =>
      api(`/api/v1/users/${encodeURIComponent(id)}/${kind}`, { method: 'POST', body: '{}' }),
    onSuccess: (_d, vars) => {
      toast(`User ${vars.kind} completed`, 'success');
      target = null;
      queryClient.invalidateQueries({ queryKey: ['users'] });
    },
    onError: (err) => toast(`Action failed: ${String(err)}`, 'error'),
  }));
  const roleTone = (role: string) => role === 'admin' ? 'danger' : role === 'reviewer' ? 'info' : role === 'researcher' ? 'success' : 'muted';
</script>

<PageHeader title="Users" description="Discord identity principals, role mapping, quota policy references and local suspension." />

{#if usersQuery.isError}
  <div class="mb-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">Failed to load users: {String(usersQuery.error)}</div>
{/if}

{#if usersQuery.isPending}
  <div class="h-40 animate-pulse rounded-lg border bg-muted/40"></div>
{:else if users.length === 0}
  <Empty title="No principals" description="Users appear after Discord OAuth login." />
{:else}
  <Table>
    <thead><tr><th>Discord user</th><th>Role</th><th>Quota</th><th>Status</th><th></th></tr></thead>
    <tbody>
      {#each users as user (user.discord_user_id ?? user.id ?? user.user_id)}
        {@const id = String(user.discord_user_id ?? user.id ?? user.user_id ?? '')}
        {@const suspended = Boolean(user.suspended ?? user.suspended_at)}
        <tr>
          <td><div class="font-medium">{user.username ?? user.display_name ?? id}</div><div class="font-mono text-xs text-muted-foreground">{id}</div></td>
          <td><Badge tone={roleTone(String(user.role ?? 'outsider'))}>{user.role ?? '—'}</Badge></td>
          <td class="text-xs text-muted-foreground">{user.quota ?? user.quota_policy ?? 'default'}</td>
          <td><Badge tone={suspended ? 'danger' : 'success'}>{suspended ? 'suspended' : 'active'}</Badge></td>
          <td class="text-right">
            <Button variant="ghost" size="sm" onclick={() => { target = user; action = suspended ? 'restore' : 'suspend'; }}>{suspended ? 'Restore' : 'Suspend'}</Button>
          </td>
        </tr>
      {/each}
    </tbody>
  </Table>
{/if}

<Dialog open={target !== null} onclose={() => (target = null)} title={`Confirm ${action}`}>
  <p>Apply <strong>{action}</strong> to <strong>{target?.username ?? target?.discord_user_id ?? target?.id}</strong>? Suspension blocks new job submissions but retains audit history.</p>
  {#snippet footer()}
    <Button variant="outline" onclick={() => (target = null)}>Cancel</Button>
    <Button variant={action === 'suspend' ? 'destructive' : 'default'} disabled={mutation.isPending} onclick={() => target && mutation.mutate({ id: String(target.discord_user_id ?? target.id ?? target.user_id), kind: action })}>
      {mutation.isPending ? 'Applying…' : 'Confirm'}
    </Button>
  {/snippet}
</Dialog>
