<!-- File: src/lib/components/aspa/sidebar.svelte
 * Purpose: Floating module rail (56px) plus contextual submenu panel for the current module.
 * Backlinks: src/lib/nav.ts, src/lib/components/aspa/layout-shell.svelte
 -->
<script lang="ts">
  import { onMount } from 'svelte';
  import { page } from '$app/state';
  import { NAV_GROUPS, navGroupFor, isActive } from '$lib/nav';
  import Icon from '$lib/components/ui/icon.svelte';
  import ThemeToggle from '$lib/components/geist/theme-toggle.svelte';

  let collapsed = $state(false);
  onMount(() => {
    collapsed = localStorage.getItem('ventero-nav-collapsed') === '1';
  });
  function toggleCollapsed() {
    collapsed = !collapsed;
    localStorage.setItem('ventero-nav-collapsed', collapsed ? '1' : '0');
  }

  const activeGroup = $derived(navGroupFor(page.url.pathname));
</script>

<div class="group/sidebar hidden items-stretch gap-3 md:flex">
  <nav class="flex shrink-0 items-stretch" aria-label="Modules">
    <div class="surface-sidebar surface-shadow-sm flex w-14 flex-col items-center gap-1 px-1.5 py-3">
      <a href="/overview" class="mb-2 flex h-9 w-9 items-center justify-center rounded-control bg-primary text-primary-foreground" aria-label="Ventero home">
        <span class="text-base leading-none" aria-hidden="true">🍲</span>
      </a>
      <ul class="flex flex-1 flex-col items-center gap-1">
        {#each NAV_GROUPS as group (group.id)}
          <li>
            <a
              href={group.items[0].href}
              title={group.label}
              aria-label={group.label}
              aria-current={activeGroup.id === group.id ? 'true' : undefined}
              class={'transition-ui flex h-9 w-9 items-center justify-center rounded-control ' +
                (activeGroup.id === group.id
                  ? 'bg-primary/20 text-primary'
                  : 'text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground')}
            >
              <Icon name={group.icon} class="h-[18px] w-[18px]" />
            </a>
          </li>
        {/each}
      </ul>
      <div class="flex flex-col items-center gap-1 border-t border-foreground/10 pt-2">
        <a
          href="/overview"
          title="Home"
          aria-label="Home"
          class="transition-ui flex h-9 w-9 items-center justify-center rounded-control text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
        >
          <Icon name="home" class="h-[18px] w-[18px]" />
        </a>
        <ThemeToggle />
      </div>
    </div>
  </nav>

  <div class={'relative ' + (collapsed ? 'w-0' : 'w-64')} role="presentation">
    <aside
      class={'surface-sidebar surface-shadow-md absolute inset-y-0 left-0 z-20 flex flex-col transition-ui ' +
        (collapsed
          ? 'w-14 items-center px-1.5 py-3 invisible opacity-0 group-hover/sidebar:visible group-hover/sidebar:opacity-100'
          : 'w-64 items-stretch p-3 visible opacity-100')}
      aria-label={activeGroup.label}
    >
      <div class={'flex items-center gap-2 ' + (collapsed ? 'mb-2 justify-center' : 'mb-3 justify-between px-2 pt-1')}>
        {#if !collapsed}<span class="text-xs font-medium text-muted-foreground">{activeGroup.label}</span>{/if}
        <button
          type="button"
          class="transition-ui inline-flex h-7 w-7 items-center justify-center rounded-control text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
          aria-label="Collapse navigation"
          title="Collapse navigation"
          onclick={toggleCollapsed}
        >
          <Icon name="pin" class="h-4 w-4" />
        </button>
      </div>
      <ul class={'list-reset flex-1 ' + (collapsed ? 'flex w-full flex-col gap-1' : 'space-y-0.5')}>
        {#each activeGroup.items as item (item.href)}
          <li class={collapsed ? 'flex justify-center' : ''}>
            <a
              href={item.href}
              title={collapsed ? item.label : undefined}
              aria-label={collapsed ? item.label : undefined}
              aria-current={isActive(page.url.pathname, item.href) ? 'page' : undefined}
              class={'transition-ui group flex min-h-9 items-center rounded-control text-sm active:scale-[0.98] ' +
                (collapsed ? 'h-9 w-full justify-center px-0 ' : 'gap-2.5 px-2.5 py-1.5 ') +
                (isActive(page.url.pathname, item.href)
                  ? 'bg-primary/15 font-medium text-foreground'
                  : 'text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground')}
            >
              <Icon name={item.icon} class="h-4 w-4 shrink-0" />
              {#if !collapsed}
                <span class="truncate">{item.label}</span>
                <Icon name="chevron" class="ml-auto h-3.5 w-3.5 opacity-0 transition-ui group-hover:translate-x-1 group-hover:opacity-100" />
              {/if}
            </a>
          </li>
        {/each}
      </ul>
      {#if !collapsed}<div class="px-2 pt-3 text-[11px] text-muted-foreground">cervantes-compute</div>{/if}
    </aside>
  </div>
</div>
