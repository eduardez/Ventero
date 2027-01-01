<!-- File: src/routes/(dashboard)/users/+page.svelte
 * Purpose: Users dashboard — Discord identities, roles, quotas and local suspension controls.
 * Backlinks: /api/v1/users, /api/v1/users/[id]/suspend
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

<PageHeader title="Users">
  {#snippet meta()}
    <span>Discord identity principals, role mapping, quota policy references and local suspension.</span>
    <span>{users.length} principals</span>
  {/snippet}
</PageHeader>

{#if usersQuery.isError}
  <div class="banner banner--danger" role="alert">Failed to load users: {String(usersQuery.error)}</div>
{/if}

{#if usersQuery.isPending}
  <div class="surface-card h-40 animate-pulse"></div>
{:else if users.length === 0}
  <div class="surface-card">
    <Empty title="No principals" description="Users appear after Discord OAuth login." icon="users" />
  </div>
{:else}
  <Table>
    <thead><tr><th>Discord user</th><th>Role</th><th>Quota</th><th>Status</th><th></th></tr></thead>
    <tbody>
      {#each users as user (user.discord_user_id ?? user.id ?? user.user_id)}
        <tr>
          <td><div class="font-medium">{user.username ?? user.display_name ?? String(user.discord_user_id ?? user.id ?? user.user_id ?? '')}</div><div class="font-mono text-xs text-muted-foreground">{String(user.discord_user_id ?? user.id ?? user.user_id ?? '')}</div></td>
          <td><Badge tone={roleTone(String(user.role ?? 'outsider'))}>{user.role ?? '—'}</Badge></td>
          <td class="text-xs text-muted-foreground">{user.quota ?? user.quota_policy ?? 'default'}</td>
          <td><Badge tone={Boolean(user.suspended ?? user.suspended_at) ? 'danger' : 'success'} dot>{Boolean(user.suspended ?? user.suspended_at) ? 'suspended' : 'active'}</Badge></td>
          <td class="text-right">
            <Button variant="ghost" size="sm" onclick={() => { target = user; action = Boolean(user.suspended ?? user.suspended_at) ? 'restore' : 'suspend'; }}>{Boolean(user.suspended ?? user.suspended_at) ? 'Restore' : 'Suspend'}</Button>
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
