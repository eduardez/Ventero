<!-- File: src/routes/(dashboard)/integrations/+page.svelte
 * Purpose: External integration status and non-destructive connection tests (ClearML, GitHub, Discord).
 * Backlinks: /api/v1/integrations, /api/v1/integrations/test-connection
 * Last: 2025-12-30 -->
<script lang="ts">
  import { createMutation, createQuery, useQueryClient } from '@tanstack/svelte-query';
  import { api, asArray } from '$lib/api';
  import PageHeader from '$lib/components/aspa/page-header.svelte';
  import Card from '$lib/components/ui/card.svelte';
  import Badge from '$lib/components/ui/badge.svelte';
  import Button from '$lib/components/ui/button.svelte';
  import Empty from '$lib/components/ui/empty.svelte';
  import { toast } from '$lib/components/ui/toast.svelte';

  const queryClient = useQueryClient();
  const integrationsQuery = createQuery(() => ({
    queryKey: ['integrations'],
    queryFn: () => api('/api/v1/integrations'),
    retry: false,
  }));
  const integrations = $derived(asArray<Record<string, any>>(integrationsQuery.data, 'integrations', 'items'));

  const testMutation = createMutation(() => ({
    mutationFn: (name: string) => api('/api/v1/integrations/test-connection', {
      method: 'POST',
      body: JSON.stringify({ integration: name }),
    }),
    onSuccess: (data) => {
      toast('Connection test completed', 'info');
      queryClient.invalidateQueries({ queryKey: ['integrations'] });
    },
    onError: (err) => toast(`Test failed: ${String(err)}`, 'error'),
  }));
  let lastResult = $state<Record<string, any> | null>(null);
  function runTest(name: string) {
    testMutation.mutate(name, { onSuccess: (data) => { lastResult = { name, result: data }; } });
  }
</script>

<PageHeader title="Integrations" description="Configured providers and non-destructive connection checks." />

{#if integrationsQuery.isError}
  <div class="mb-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">Failed to load integrations: {String(integrationsQuery.error)}</div>
{/if}

{#if integrationsQuery.isPending}
  <div class="grid gap-4 sm:grid-cols-2"><div class="h-36 animate-pulse rounded-lg border bg-muted/40"></div><div class="h-36 animate-pulse rounded-lg border bg-muted/40"></div></div>
{:else if integrations.length === 0}
  <Empty title="No integrations reported" description="The integrations endpoint returned no entries." />
{:else}
  <div class="grid gap-4 sm:grid-cols-2">
    {#each integrations as integration (integration.name ?? integration.id ?? integration.provider)}
      {@const name = String(integration.name ?? integration.id ?? integration.provider ?? 'integration')}
      <Card class="p-5">
        <div class="flex items-start justify-between gap-3">
          <div>
            <h2 class="font-semibold">{name}</h2>
            {#if integration.description}<p class="mt-1 text-xs text-muted-foreground">{integration.description}</p>{/if}
          </div>
          <Badge tone={integration.status === 'ok' || integration.status === 'connected' || integration.healthy ? 'success' : integration.status === 'error' ? 'danger' : 'muted'}>
            {integration.status ?? integration.state ?? 'unknown'}
          </Badge>
        </div>
        <dl class="mt-3 space-y-1 text-xs text-muted-foreground">
          {#if integration.host}<div class="flex justify-between"><dt>Host</dt><dd class="font-mono">{integration.host}</dd></div>{/if}
          {#if integration.last_checked_at}<div class="flex justify-between"><dt>Last checked</dt><dd>{integration.last_checked_at}</dd></div>{/if}
        </dl>
        <div class="mt-4 flex items-center justify-between gap-2">
          <Button variant="outline" size="sm" disabled={testMutation.isPending} onclick={() => runTest(name)}>
            {testMutation.isPending && testMutation.variables === name ? 'Testing…' : 'Test connection'}
          </Button>
        </div>
      </Card>
    {/each}
  </div>
{/if}

{#if lastResult}
  <section class="mt-6">
    <h2 class="mb-2 text-sm font-semibold">Last test result — {lastResult.name}</h2>
    <pre class="max-h-64 overflow-auto rounded-md border bg-muted p-3 text-xs">{JSON.stringify(lastResult.result, null, 2)}</pre>
  </section>
{/if}
