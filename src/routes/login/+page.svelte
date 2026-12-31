<!-- File: src/routes/login/+page.svelte
 * Purpose: Discord OAuth login entry.
 * Backlinks: /api/v1/auth, src/routes/(dashboard)/+layout.server.ts
 * Last: 2025-12-30 -->
<script lang="ts">
  import { api } from '$lib/api';
  import Card from '$lib/components/ui/card.svelte';
  import Button from '$lib/components/ui/button.svelte';
  import ToastViewport, { toast } from '$lib/components/ui/toast.svelte';

  let busy = $state(false);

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

<main class="flex min-h-screen items-center justify-center bg-background p-6">
  <Card class="w-full max-w-sm p-6">
    <div class="mb-4 flex items-center gap-2">
      <span class="flex h-8 w-8 items-center justify-center rounded-md bg-primary text-sm font-bold text-primary-foreground">V</span>
      <div>
        <h1 class="text-base font-semibold">Ventero</h1>
        <p class="text-xs text-muted-foreground">cervantes-compute</p>
      </div>
    </div>
    <p class="mb-4 text-xs text-muted-foreground">
      Sign in with Discord. Access requires membership in the configured guild.
    </p>
    <Button variant="outline" class="w-full" disabled={busy} onclick={oauth}>Continue with Discord</Button>
  </Card>
</main>
<ToastViewport />
