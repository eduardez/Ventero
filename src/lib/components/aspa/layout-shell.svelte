<!-- File: src/lib/components/aspa/layout-shell.svelte
 * Purpose: App shell with sidebar, header and toast viewport.
 * Backlinks: src/routes/(dashboard)/+layout.svelte
 * Last: 2025-12-30 -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import Sidebar from './sidebar.svelte';
  import ThemeToggle from '$lib/components/geist/theme-toggle.svelte';
  import ToastViewport from '$lib/components/ui/toast.svelte';
  import Icon from '$lib/components/ui/icon.svelte';
  let { user = '', children }: { user?: string; children?: Snippet } = $props();
</script>
<div class="flex min-h-screen">
  <aside class="fixed inset-y-0 left-0 top-0 z-40 w-64 border-r border-aspa-border bg-aspa-sidebar pt-4">
    <Sidebar />
  </aside>
  <div class="ml-64 flex min-h-screen flex-1 flex-col">
    <header class="sticky top-0 z-30 flex h-14 items-center justify-between gap-4 border-b border-aspa-border bg-background/95 px-6 backdrop-blur">
      <div class="flex items-center gap-2 text-sm text-muted-foreground">
        <Icon name="workers" class="h-4 w-4" />
        <span>cervantes-compute</span>
      </div>
      <div class="flex items-center gap-3">
        {#if user}<span class="text-xs text-muted-foreground">{user}</span>{/if}
        <ThemeToggle />
      </div>
    </header>
    <main class="flex-1 px-6 py-6">
      {@render children?.()}
    </main>
  </div>
</div>
<ToastViewport />
