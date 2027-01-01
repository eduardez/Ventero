<!-- File: src/routes/login/+page.svelte
 * Purpose: Discord OAuth login entry — shell-less split layout with job lifecycle panel.
 * Backlinks: /api/v1/auth, src/routes/(dashboard)/+layout.server.ts
 -->
<script lang="ts">
  import { api } from '$lib/api';
  import Button from '$lib/components/ui/button.svelte';
  import ToastViewport, { toast } from '$lib/components/ui/toast.svelte';

  let busy = $state(false);

  const lifecycle = [
    { state: 'SUBMITTED', tone: 'text-warning' },
    { state: 'VALIDATING', tone: 'text-primary' },
    { state: 'PENDING_REVIEW', tone: 'text-primary' },
    { state: 'QUEUED', tone: 'text-primary' },
    { state: 'RUNNING', tone: 'text-primary' },
    { state: 'COMPLETED', tone: 'text-success' },
  ];

  async function oauth() {
    busy = true;
    try {
      const res = await api<{ authorize_url: string }>('/api/v1/auth?format=json');
      window.location.href = res.authorize_url;
    } catch (err) {
      toast(`OAuth unavailable: ${String(err)}`, 'error');
    } finally {
      busy = false;
    }
  }
</script>

<main class="grid min-h-dvh bg-background lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
  <section class="flex flex-col justify-center px-6 py-12 sm:px-12 lg:px-16">
    <div class="mx-auto w-full max-w-sm">
      <div class="mb-8 flex items-center gap-2.5">
        <span class="flex h-9 w-9 items-center justify-center rounded-control bg-primary text-primary-foreground"><span class="text-base leading-none" aria-hidden="true">🍲</span></span>
        <div>
          <h1 class="font-display text-xl font-semibold tracking-tight">Ventero</h1>
          <p class="text-xs text-muted-foreground">cervantes-compute</p>
        </div>
      </div>
      <p class="mb-6 text-sm text-muted-foreground">
        Sign in with Discord to operate the GPU fleet. Access requires membership in the configured guild.
      </p>
      <Button size="lg" class="w-full" disabled={busy} onclick={oauth}>
        {busy ? 'Redirecting…' : 'Continue with Discord'}
      </Button>
      <p class="mt-4 text-xs text-muted-foreground">
        Privileged operations fail closed while Discord is unavailable.
      </p>
    </div>
  </section>

  <section class="surface-card hidden rounded-none rounded-l-2xl lg:flex lg:flex-col lg:justify-center lg:p-16" aria-hidden="true">
    <div class="mx-auto w-full max-w-md">
      <p class="text-xs font-medium text-muted-foreground">Job lifecycle</p>
      <ol class="mt-4 space-y-3">
        {#each lifecycle as step, index (step.state)}
          <li class="flex items-center gap-3 text-sm">
            <span class="flex h-6 w-6 items-center justify-center rounded-full bg-foreground/10 font-mono text-[11px] text-muted-foreground">{index + 1}</span>
            <span class={'font-mono text-xs ' + step.tone}>{step.state}</span>
          </li>
        {/each}
      </ol>
      <div class="mt-8 border-t border-foreground/10 pt-4 text-xs text-muted-foreground">
        PostgreSQL is the source of truth. ClearML is the execution backend, never the record.
      </div>
    </div>
  </section>
</main>
<ToastViewport />
