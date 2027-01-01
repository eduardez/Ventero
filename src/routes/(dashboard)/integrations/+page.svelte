<!-- File: src/routes/(dashboard)/integrations/+page.svelte
 * Purpose: External integration status and non-destructive connection tests (ClearML only; others disabled).
 * Backlinks: /api/v1/integrations, /api/v1/integrations/test-connection
 -->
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
    mutationFn: (name: string) => api<Record<string, any>>('/api/v1/integrations/test-connection', {
      method: 'POST',
      body: JSON.stringify({ integration: name }),
    }),
    onSuccess: (data, name) => {
      lastResult = { name, result: data };
      toast(data?.ok ? 'Connection test succeeded' : 'Connection test failed', data?.ok ? 'success' : 'error');
      queryClient.invalidateQueries({ queryKey: ['integrations'] });
    },
    onError: (err, name) => {
      lastResult = { name, result: { ok: false, status: 'error', error: String(err) } };
      toast(`Test failed: ${String(err)}`, 'error');
    },
  }));
  let lastResult = $state<{ name: string; result: Record<string, any> } | null>(null);
  function providerName(integration: Record<string, any>): string {
    return String(integration.provider ?? integration.id ?? integration.name ?? 'integration');
  }
  function canTest(integration: Record<string, any>): boolean {
    return providerName(integration) === 'clearml' && integration.status === 'configured';
  }
  function runTest(name: string) {
    testMutation.mutate(name);
  }
</script>

<PageHeader title="Integrations">
  {#snippet meta()}
    <span>Configured providers and non-destructive connection checks.</span>
    <span>{integrations.length} providers</span>
  {/snippet}
</PageHeader>

{#if integrationsQuery.isError}
  <div class="banner banner--danger" role="alert">Failed to load integrations: {String(integrationsQuery.error)}</div>
{/if}

{#if integrationsQuery.isPending}
  <div class="grid gap-4 sm:grid-cols-2"><div class="surface-card h-36 animate-pulse"></div><div class="surface-card h-36 animate-pulse"></div></div>
{:else if integrations.length === 0}
  <div class="surface-card">
    <Empty title="No integrations reported" description="The integrations endpoint returned no entries." icon="integrations" />
  </div>
{:else}
  <div class="grid gap-4 sm:grid-cols-2">
    {#each integrations as integration (integration.id ?? integration.provider ?? integration.name)}
      <Card class="p-5">
        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0">
            <h2 class="font-display text-sm font-semibold">{String(integration.name ?? integration.id ?? integration.provider ?? 'integration')}</h2>
            {#if integration.description}<p class="mt-1 text-xs text-muted-foreground">{integration.description}</p>{/if}
          </div>
          <Badge tone={integration.status === 'ok' || integration.status === 'connected' || integration.healthy ? 'success' : integration.status === 'error' ? 'danger' : 'muted'} dot>
            {integration.status ?? integration.state ?? 'unknown'}
          </Badge>
        </div>
        <dl class="mt-3 space-y-1 text-xs text-muted-foreground">
          {#if integration.host}<div class="flex justify-between gap-3"><dt>Host</dt><dd class="truncate font-mono">{integration.host}</dd></div>{/if}
          {#if integration.last_checked_at}<div class="flex justify-between gap-3"><dt>Last checked</dt><dd>{integration.last_checked_at}</dd></div>{/if}
        </dl>
        <div class="mt-4 flex items-center justify-between gap-2">
          {#if canTest(integration)}
            <Button variant="outline" size="sm" disabled={testMutation.isPending} onclick={() => runTest(providerName(integration))}>
              {testMutation.isPending && testMutation.variables === providerName(integration) ? 'Testing…' : 'Test connection'}
            </Button>
          {:else}
            <Button variant="outline" size="sm" disabled>Test connection</Button>
          {/if}
          <span class="text-[11px] text-muted-foreground">
            {integration.status !== 'configured' ? 'not configured' : canTest(integration) ? 'live auth check (ClearML)' : 'live test not implemented'}
          </span>
        </div>
      </Card>
    {/each}
  </div>
{/if}

{#if lastResult}
  <section>
    <h2 class="mb-2 font-display text-sm font-semibold">Last test result — {lastResult.name}</h2>
    <pre class="max-h-64 overflow-auto rounded-[0.625rem] border border-foreground/10 bg-foreground/[0.06] p-3 font-mono text-xs">{JSON.stringify(lastResult.result, null, 2)}</pre>
  </section>
{/if}
