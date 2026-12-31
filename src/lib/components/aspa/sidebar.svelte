<!-- File: src/lib/components/aspa/sidebar.svelte
 * Purpose: Dashboard navigation sidebar linking all 10 P0 pages.
 * Backlinks: src/routes/(dashboard)/+layout.svelte
 * Last: 2025-12-30 -->
<script lang="ts">
  import { page } from '$app/state';
  import Icon from '$lib/components/ui/icon.svelte';
  const items = [
    { href: '/overview', label: 'Overview', icon: 'overview' },
    { href: '/workers', label: 'GPU Pool & Workers', icon: 'workers' },
    { href: '/jobs', label: 'Jobs', icon: 'jobs' },
    { href: '/queues', label: 'Queues & Scheduler', icon: 'queues' },
    { href: '/integrations', label: 'Integrations', icon: 'integrations' },
    { href: '/settings', label: 'Settings', icon: 'settings' },
    { href: '/users', label: 'Users', icon: 'users' },
    { href: '/audit', label: 'Audit', icon: 'audit' },
    { href: '/playground', label: 'API Playground', icon: 'playground' },
  ];
</script>
<nav class="flex h-full flex-col">
  <div class="px-4 pb-4">
    <a href="/overview" class="flex items-center gap-2 rounded-md px-2 py-1.5">
      <span class="flex h-7 w-7 items-center justify-center rounded-md bg-primary text-xs font-bold text-primary-foreground">V</span>
      <span class="text-sm font-semibold">Ventero</span>
    </a>
  </div>
  <div class="flex-1 space-y-0.5 overflow-y-auto px-2">
    {#each items as item (item.href)}
      <a
        href={item.href}
        aria-current={page.url.pathname === item.href || page.url.pathname.startsWith(item.href + '/') ? 'page' : undefined}
        class={page.url.pathname === item.href || page.url.pathname.startsWith(item.href + '/')
          ? 'flex items-center gap-2.5 rounded-md bg-accent px-2.5 py-2 text-sm font-medium text-accent-foreground'
          : 'flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm text-muted-foreground hover:bg-accent hover:text-foreground'}
      >
        <Icon name={item.icon} class="h-4 w-4" />
        {item.label}
      </a>
    {/each}
  </div>
  <div class="border-t px-4 py-3 text-xs text-muted-foreground">
    cervantes-compute · MVP
  </div>
</nav>
