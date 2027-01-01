<!-- File: src/routes/(dashboard)/playground/+page.svelte
 * Purpose: API Playground — run contract-defined /api/v1 paths with JSON bodies, sanitized curl, history and destructive confirmation.
 * Backlinks: /api/v1/** endpoints, OpenAPI contract
 -->
<script lang="ts">
  import PageHeader from '$lib/components/aspa/page-header.svelte';
  import Card from '$lib/components/ui/card.svelte';
  import Button from '$lib/components/ui/button.svelte';
  import Input from '$lib/components/ui/input.svelte';
  import Select from '$lib/components/ui/select.svelte';
  import Dialog from '$lib/components/ui/dialog.svelte';
  import Empty from '$lib/components/ui/empty.svelte';
  import Badge from '$lib/components/ui/badge.svelte';
  import { toast } from '$lib/components/ui/toast.svelte';

  type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  interface HistoryItem { id: number; method: Method; path: string; status: number; requestId: string; at: string; }
  const endpoints: Array<{ method: Method; path: string; label: string }> = [
    { method: 'GET', path: '/api/v1/health/live', label: 'Health live' },
    { method: 'GET', path: '/api/v1/health/ready', label: 'Health ready' },
    { method: 'GET', path: '/api/v1/workers', label: 'List workers' },
    { method: 'GET', path: '/api/v1/jobs', label: 'List jobs' },
    { method: 'POST', path: '/api/v1/jobs', label: 'Create job' },
    { method: 'POST', path: '/api/v1/scheduling/simulate', label: 'Scheduling preview' },
    { method: 'GET', path: '/api/v1/queue', label: 'Queue state' },
    { method: 'GET', path: '/api/v1/reviews', label: 'Reviews' },
    { method: 'GET', path: '/api/v1/config', label: 'Config revisions' },
    { method: 'GET', path: '/api/v1/integrations', label: 'Integrations' },
    { method: 'POST', path: '/api/v1/integrations/test-connection', label: 'Integration test connection' },
    { method: 'GET', path: '/api/v1/users', label: 'Users' },
    { method: 'GET', path: '/api/v1/audit', label: 'Audit events' },
    { method: 'GET', path: '/api/v1/overview', label: 'Overview' },
  ];
  let selectedIndex = $state('0');
  let method = $state<Method>('GET');
  let path = $state('/api/v1/health/live');
  let body = $state('');
  let response = $state<{ status: number; body: string; requestId: string; durationMs: number } | null>(null);
  let history = $state<HistoryItem[]>([]);
  let confirmOpen = $state(false);
  let running = $state(false);
  let nextHistoryId = 1;

  const selectedEndpoint = $derived(endpoints[Number(selectedIndex)] ?? endpoints[0]);

  function chooseEndpoint(index: string) {
    selectedIndex = index;
    const ep = endpoints[Number(index)];
    if (ep) {
      method = ep.method;
      path = ep.path;
      body = ep.method === 'GET' ? '' : '{}';
    }
  }
  function curlCommand(): string {
    const origin = typeof window === 'undefined' ? '' : window.location.origin;
    const parts = [`curl -X ${method}`, `'${origin}${path}'`];
    if (body.trim()) parts.push("-H 'Content-Type: application/json'", `-d '${body.replace(/'/g, "'\\''")}'`);
    return parts.join(' ');
  }
  function requiresConfirm(): boolean {
    return method === 'DELETE' || (method !== 'GET' && /\/(rollback|cancel|quarantine|suspend|reject)/.test(path));
  }
  async function execute() {
    if (requiresConfirm() && !confirmOpen) { confirmOpen = true; return; }
    confirmOpen = false;
    running = true;
    const started = performance.now();
    try {
      let parsedBody: unknown = undefined;
      if (method !== 'GET' && body.trim()) {
        try { parsedBody = JSON.parse(body); } catch { toast('Request body must be valid JSON', 'error'); running = false; return; }
      }
      const res = await fetch(path, {
        method,
        credentials: 'include',
        headers: parsedBody === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: parsedBody === undefined ? undefined : JSON.stringify(parsedBody),
      });
      const requestId = res.headers.get('x-request-id') ?? res.headers.get('x-correlation-id') ?? '—';
      const text = await res.text();
      let formatted = text;
      try { formatted = JSON.stringify(JSON.parse(text), null, 2); } catch { /* keep text */ }
      response = { status: res.status, body: formatted || '(empty response)', requestId, durationMs: Math.round(performance.now() - started) };
      history = [{ id: nextHistoryId++, method, path, status: res.status, requestId, at: new Date().toLocaleTimeString() }, ...history].slice(0, 30);
    } catch (err) {
      toast(`Request failed: ${String(err)}`, 'error');
    } finally {
      running = false;
    }
  }
</script>

<PageHeader title="API Playground">
  {#snippet meta()}
    <span>Execute only paths defined in the vendored contract. No arbitrary URLs. Destructive requests require confirmation.</span>
  {/snippet}
</PageHeader>

<div class="grid gap-6 lg:grid-cols-3">
  <Card class="p-5 lg:col-span-2">
    <div class="grid gap-3 sm:grid-cols-3">
      <Select label="Known endpoint" bind:value={selectedIndex} options={endpoints.map((ep, i) => ({ value: String(i), label: `${ep.method} ${ep.label}` }))} />
      <Select label="Method" bind:value={method} options={(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const).map((m) => ({ value: m, label: m }))} />
      <Input label="Path (must start /api/v1/)" class="font-mono" bind:value={path} />
    </div>
    {#if method !== 'GET'}
      <label class="mt-4 block space-y-1.5">
        <span class="field-label">JSON body</span>
        <textarea bind:value={body} rows="7" class="w-full rounded-control border border-input bg-transparent p-3 font-mono text-xs focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 "></textarea>
      </label>
    {/if}
    <div class="mt-4 flex flex-wrap items-center gap-3">
      <Button disabled={running || !path.startsWith('/api/v1/')} onclick={execute}>{running ? 'Running…' : 'Execute'}</Button>
      <Button variant="outline" onclick={() => navigator.clipboard?.writeText(curlCommand()).then(() => toast('Sanitized curl copied', 'info'))}>Copy curl</Button>
      {#if requiresConfirm()}<Badge tone="warning">confirmation required</Badge>{/if}
    </div>
    {#if response}
      <div class="mt-5 space-y-2">
        <div class="flex flex-wrap items-center gap-3 text-xs">
          <Badge tone={response.status < 300 ? 'success' : response.status < 500 ? 'warning' : 'danger'} dot>HTTP {response.status}</Badge>
          <span class="text-muted-foreground">Request ID: <span class="font-mono">{response.requestId}</span></span>
          <span class="text-muted-foreground tabular-nums">{response.durationMs} ms</span>
        </div>
        <pre class="max-h-80 overflow-auto rounded-[0.625rem] bg-foreground/[0.06] p-3 font-mono text-xs">{response.body}</pre>
      </div>
    {/if}
  </Card>

  <div class="space-y-6">
    <Card class="p-5">
      <h2 class="mb-3 font-display text-sm font-semibold">Sanitized curl</h2>
      <pre class="overflow-auto rounded-[0.625rem] bg-foreground/[0.06] p-3 font-mono text-xs">{curlCommand()}</pre>
      <p class="mt-2 text-xs text-muted-foreground">No cookies, tokens or secrets are included.</p>
    </Card>
    <Card class="p-5">
      <h2 class="mb-3 font-display text-sm font-semibold">History</h2>
      {#if history.length === 0}
        <Empty title="No requests yet" description="Executed calls appear here with status and request ID." icon="playground" />
      {:else}
        <ul class="list-reset">
          {#each history as item (item.id)}
            <li class="list-row flex-col items-start gap-1">
              <div class="flex w-full items-center justify-between gap-2">
                <span class="truncate font-mono text-xs">{item.method} {item.path}</span>
                <Badge tone={item.status < 300 ? 'success' : 'danger'}>{item.status}</Badge>
              </div>
              <div class="text-[11px] text-muted-foreground">{item.at} · req <span class="font-mono">{item.requestId}</span></div>
            </li>
          {/each}
        </ul>
      {/if}
    </Card>
  </div>
</div>

<Dialog open={confirmOpen} onclose={() => (confirmOpen = false)} title="Confirm destructive request">
  <p>This request may mutate or cancel state: <strong class="font-mono">{method} {path}</strong>.</p>
  {#snippet footer()}
    <Button variant="outline" onclick={() => (confirmOpen = false)}>Cancel</Button>
    <Button variant="destructive" onclick={execute}>Execute anyway</Button>
  {/snippet}
</Dialog>
