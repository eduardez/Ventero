<!-- File: src/lib/components/aspa/layout-shell.svelte
 * Purpose: App shell — floating module rail + contextual submenu on desktop, bottom nav on mobile.
 * Backlinks: src/routes/(dashboard)/+layout.svelte, src/lib/components/aspa/sidebar.svelte, mobile-nav.svelte
 -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import Sidebar from './sidebar.svelte';
  import MobileNav from './mobile-nav.svelte';
  import ToastViewport from '$lib/components/ui/toast.svelte';
  import Icon from '$lib/components/ui/icon.svelte';
  let { user = '', children }: { user?: string; children?: Snippet } = $props();
</script>

<a href="#main" class="skip-link">Skip to content</a>
<div class="flex min-h-dvh bg-background text-foreground">
  <div class="hidden md:flex md:flex-row md:gap-3 md:p-3 lg:p-4">
    <Sidebar />
  </div>
  <div class="flex min-w-0 flex-1 flex-col">
    <header class="sticky top-0 z-30 flex justify-center px-4 pt-3 sm:px-6 lg:px-8">
      <div class="glass-bar flex h-11 w-full max-w-5xl items-center justify-between gap-4 rounded-pill border border-foreground/10 px-4">
        <div class="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
          <Icon name="workers" class="h-4 w-4 shrink-0 text-primary" />
          <span class="truncate">cervantes-compute</span>
        </div>
        {#if user}<span class="truncate text-xs text-muted-foreground">{user}</span>{/if}
      </div>
    </header>
    <main id="main" class="min-w-0 flex-1 px-4 pb-[max(calc(env(safe-area-inset-bottom)+5.5rem),6rem)] pt-4 sm:px-6 md:pb-8 lg:px-8">
      <div class="page-chrome">
        <div class="page-chrome__body">
          {@render children?.()}
        </div>
      </div>
    </main>
  </div>
</div>
<MobileNav />
<ToastViewport />
