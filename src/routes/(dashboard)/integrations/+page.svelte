<!-- File: src/routes/(dashboard)/integrations/+page.svelte
 * Purpose: Integrations dashboard — Discord / GitHub / ClearML tabs with
 *          versioned config, masked secrets, Test connection, discovery,
 *          rollback and persistent per-integration status banners.
 * Backlinks: /api/v1/integrations/**, src/lib/server/integrations/service.ts
 -->
<script lang="ts">
  import { createMutation, createQuery, useQueryClient } from '@tanstack/svelte-query';
  import { api, asArray } from '$lib/api';
  import PageHeader from '$lib/components/aspa/page-header.svelte';
  import Card from '$lib/components/ui/card.svelte';
  import Badge from '$lib/components/ui/badge.svelte';
  import Button from '$lib/components/ui/button.svelte';
  import Empty from '$lib/components/ui/empty.svelte';

  type IntegrationView = {
    id: string;
    name: string;
    status: string;
    status_detail: string | null;
    version: number;
    last_test_at: string | null;
    last_test_ok: boolean | null;
    config: Record<string, any>;
    secrets: Array<{ key: string; masked: string; version: number; updated_at: string }>;
    env: Record<string, any>;
  };
  type Revision = {
    id: string;
    version: number;
    change_type: string;
    changed_by: string;
    summary: Record<string, any>;
    created_at: string;
  };

  const queryClient = useQueryClient();
  const integrationsQuery = createQuery(() => ({
    queryKey: ['integrations'],
    queryFn: () => api<{ integrations: IntegrationView[] }>('/api/v1/integrations'),
    retry: false,
  }));
  const integrations = $derived(asArray<IntegrationView>(integrationsQuery.data, 'integrations'));
  let activeTab = $state<string>('discord');
  const active = $derived(integrations.find((i) => i.id === activeTab) ?? null);

  const revisionsQuery = createQuery(() => ({
    queryKey: ['integrations', activeTab, 'revisions'],
    queryFn: () => api<{ integration: IntegrationView; revisions: Revision[] }>(`/api/v1/integrations/${activeTab}/config`),
    retry: false,
  }));
  const revisions = $derived(revisionsQuery.data?.revisions ?? []);

  let drafts = $state<Record<string, string>>({});
  let secretInputs = $state<Record<string, string>>({});
  let discoverResult = $state<Record<string, any> | null>(null);
  let lastTest = $state<Record<string, any> | null>(null);

  const currentDraft = $derived(active ? (drafts[active.id] ?? JSON.stringify(active.config, null, 2)) : '');

  function statusTone(status: string): 'success' | 'danger' | 'muted' | 'warning' {
    if (status === 'CONNECTED') return 'success';
    if (status === 'DEGRADED') return 'warning';
    if (status === 'DISCONNECTED') return 'danger';
    return 'muted';
  }

  const saveMutation = createMutation(() => ({
    mutationFn: ({ integration, config }: { integration: string; config: unknown }) =>
      api(`/api/v1/integrations/${integration}/config`, { method: 'PUT', body: JSON.stringify({ config }) }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['integrations'] }),
  }));

  const testMutation = createMutation(() => ({
    mutationFn: (integration: string) =>
      api<Record<string, any>>(`/api/v1/integrations/${integration}/test-connection`, { method: 'POST', body: '{}' }),
    onSuccess: (data) => {
      lastTest = data;
      queryClient.invalidateQueries({ queryKey: ['integrations'] });
    },
    onError: (e) => { lastTest = { ok: false, detail: String(e) }; },
  }));

  const rollbackMutation = createMutation(() => ({
    mutationFn: ({ integration, version }: { integration: string; version: number }) =>
      api(`/api/v1/integrations/${integration}/rollback`, { method: 'POST', body: JSON.stringify({ version }) }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['integrations'] }),
  }));

  const secretMutation = createMutation(() => ({
    mutationFn: ({ integration, key, value }: { integration: string; key: string; value: string }) =>
      api(`/api/v1/integrations/${integration}/secrets`, { method: 'PUT', body: JSON.stringify({ key, value }) }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['integrations'] }),
  }));

  const discoverMutation = createMutation(() => ({
    mutationFn: (integration: string) =>
      api<Record<string, any>>(`/api/v1/integrations/${integration}/discover`),
    onSuccess: (data) => { discoverResult = data; },
    onError: (e) => { discoverResult = { error: String(e) }; },
  }));

  function saveConfig() {
    if (!active) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(currentDraft);
    } catch {
      saveMutation.mutate({ integration: active.id, config: null });
      alert('Config must be valid JSON');
      return;
    }
    saveMutation.mutate({ integration: active.id, config: parsed });
  }
  function saveSecret(key: string) {
    if (!active) return;
    const value = secretInputs[key]?.trim();
    if (!value) return;
    secretMutation.mutate({ integration: active.id, key, value });
    secretInputs = { ...secretInputs, [key]: '' };
  }
</script>

<PageHeader title="Integrations">
  {#snippet meta()}
    <span>Operational config (versioned, audited) and credentials. Boot env stays minimal.</span>
    <span>{integrations.length} integrations</span>
  {/snippet}
</PageHeader>

{#if integrationsQuery.isError}
  <div class="banner banner--danger" role="alert">Failed to load integrations: {String(integrationsQuery.error)}</div>
{/if}

<div class="mb-4 flex flex-wrap gap-2">
  {#each integrations as integration (integration.id)}
    <button
      class="rounded-md border px-3 py-1.5 text-xs font-medium {activeTab === integration.id ? 'border-foreground/40 bg-foreground/10' : 'border-foreground/10 text-muted-foreground'}"
      onclick={() => { activeTab = integration.id; discoverResult = null; lastTest = null; }}
    >
      {integration.name}
    </button>
  {/each}
</div>

{#each integrations.filter((i) => i.status !== 'CONNECTED' && i.status !== 'NOT_CONFIGURED') as integration (integration.id)}
  <div class="banner banner--warning mb-2" role="status">
    {integration.name} is {integration.status}{#if integration.status_detail}: {integration.status_detail}{/if}.
    <button class="underline" onclick={() => (activeTab = integration.id)}>Open {integration.name} tab</button>
  </div>
{/each}

{#if integrationsQuery.isPending}
  <div class="surface-card h-40 animate-pulse"></div>
{:else if !active}
  <div class="surface-card">
    <Empty title="No integrations" description="Integrations endpoint returned no entries." icon="integrations" />
  </div>
{:else}
  <div class="grid gap-4">
    <Card class="p-5">
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 class="font-display text-sm font-semibold">{active.name}</h2>
          <p class="mt-1 text-xs text-muted-foreground">
            Status <strong>{active.status}</strong> · config v{active.version}
            {#if active.last_test_at} · last tested {active.last_test_at}{/if}
          </p>
          {#if active.status_detail}<p class="mt-1 text-xs text-muted-foreground">{active.status_detail}</p>{/if}
        </div>
        <div class="flex items-center gap-2">
          <Badge tone={statusTone(active.status)} dot>{active.status}</Badge>
          <Button variant="outline" size="sm" disabled={testMutation.isPending} onclick={() => testMutation.mutate(active.id)}>
            {testMutation.isPending ? 'Testing…' : 'Test connection'}
          </Button>
        </div>
      </div>

      {#if lastTest}
        <pre class="mt-3 max-h-48 overflow-auto rounded-md border border-foreground/10 bg-foreground/[0.06] p-2 font-mono text-[11px]">{JSON.stringify(lastTest, null, 2)}</pre>
      {/if}

      <div class="mt-4 rounded-md border border-foreground/10 p-3 text-xs">
        <div class="mb-1 font-semibold">Env-provided basics (read-only)</div>
        <pre class="max-h-40 overflow-auto font-mono text-[11px] text-muted-foreground">{JSON.stringify(active.env, null, 2)}</pre>
      </div>

      <div class="mt-4">
        <label class="mb-1 block text-xs font-semibold" for="config-json">Config JSON (non-secret)</label>
        <textarea
          id="config-json"
          class="min-h-56 w-full rounded-md border border-foreground/15 bg-background p-2 font-mono text-xs"
          value={currentDraft}
          oninput={(e) => (drafts = { ...drafts, [active.id]: e.currentTarget.value })}
        ></textarea>
        <div class="mt-2 flex gap-2">
          <Button variant="outline" size="sm" disabled={saveMutation.isPending} onclick={saveConfig}>
            {saveMutation.isPending ? 'Saving…' : 'Save new revision'}
          </Button>
          <Button variant="outline" size="sm" disabled={discoverMutation.isPending} onclick={() => discoverMutation.mutate(active.id)}>
            {discoverMutation.isPending ? 'Discovering…' : 'Discover'}
          </Button>
        </div>
        {#if saveMutation.isError}<p class="mt-1 text-xs text-danger">{String(saveMutation.error)}</p>{/if}
      </div>

      {#if discoverResult}
        <pre class="mt-3 max-h-64 overflow-auto rounded-md border border-foreground/10 bg-foreground/[0.06] p-2 font-mono text-[11px]">{JSON.stringify(discoverResult, null, 2)}</pre>
      {/if}
    </Card>

    <Card class="p-5">
      <h3 class="font-display text-sm font-semibold">Secrets (masked, encrypted at rest)</h3>
      {#if active.secrets.length === 0}
        <p class="mt-1 text-xs text-muted-foreground">No secrets stored.</p>
      {:else}
        <ul class="mt-2 space-y-1 text-xs">
          {#each active.secrets as secret (secret.key)}
            <li class="flex justify-between gap-2">
              <span class="font-mono">{secret.key}</span>
              <span class="font-mono text-muted-foreground">{secret.masked} (v{secret.version})</span>
            </li>
          {/each}
        </ul>
      {/if}
      {#if active.id === 'clearml'}
        <div class="mt-3 grid gap-2 sm:grid-cols-2">
          {#each ['accessKey', 'secretKey'] as key (key)}
            <div class="flex gap-2">
              <input
                class="min-w-0 flex-1 rounded-md border border-foreground/15 bg-background px-2 py-1 text-xs"
                type="password"
                placeholder={key}
                value={secretInputs[key] ?? ''}
                oninput={(e) => (secretInputs = { ...secretInputs, [key]: e.currentTarget.value })}
              />
              <Button variant="outline" size="sm" onclick={() => saveSecret(key)}>Save {key}</Button>
            </div>
          {/each}
        </div>
      {:else}
        <p class="mt-2 text-xs text-muted-foreground">Credentials for this integration stay in env.</p>
      {/if}
    </Card>

    <Card class="p-5">
      <h3 class="font-display text-sm font-semibold">Revision history</h3>
      {#if revisions.length === 0}
        <p class="mt-1 text-xs text-muted-foreground">No revisions yet.</p>
      {:else}
        <ul class="mt-2 space-y-2 text-xs">
          {#each [...revisions].reverse() as rev (rev.id)}
            <li class="flex flex-wrap items-center justify-between gap-2 border-b border-foreground/5 pb-1">
              <span>
                v{rev.version} · {rev.change_type} · by {rev.changed_by} · {rev.created_at}
              </span>
              {#if rev.version < active.version}
                <Button variant="outline" size="sm" onclick={() => rollbackMutation.mutate({ integration: active.id, version: rev.version })}>
                  Roll back to v{rev.version}
                </Button>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    </Card>
  </div>
{/if}
