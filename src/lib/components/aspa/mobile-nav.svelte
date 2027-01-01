<!-- File: src/lib/components/aspa/mobile-nav.svelte
 * Purpose: Fixed mobile bottom bar copied from gotoi with module/submenu chip rails below 768px.
 * Explain: Ported Aspa shell: Menu/Submenu/Settings chips stay one row and scroll sideways; edge fades mark leftover items. Dismiss runs on the next pointerdown outside the pill.
 * See: ../gotoi/dashboard/src/lib/components/aspa/app-shell/MobileBottomNav.svelte, src/lib/nav.ts
 -->
<script lang="ts">
  import { page } from '$app/state';
  import ThemeToggle from '$lib/components/geist/theme-toggle.svelte';
  import Icon from '$lib/components/ui/icon.svelte';
  import { NAV_GROUPS, isActive as isNavActive } from '$lib/nav';

  type MobileNavItem = {
    name: string;
    href?: string;
    icon: string;
    action?: () => void;
    disabled?: boolean;
  };

  type MobileModule = {
    id: string;
    name: string;
    href?: string;
    icon: string;
    navigation: MobileNavItem[];
  };

  const toNavItem = (item: { href: string; label: string; icon: string }): MobileNavItem => ({
    name: item.label,
    href: item.href,
    icon: item.icon,
  });

  const modules: MobileModule[] = NAV_GROUPS.map((group) => ({
    id: group.id,
    name: group.label,
    href: group.items[0]?.href,
    icon: group.icon,
    navigation: group.items.map(toNavItem),
  }));

  let {
    showLabels = true,
    class: className = '',
  }: { showLabels?: boolean; class?: string } = $props();

  const currentPath = $derived(page.url.pathname);
  const currentModule = $derived(
    modules.find((module) => moduleIsActive(module, currentPath))
  );
  const showingSettings = $derived(
    currentPath === '/settings' || currentPath.startsWith('/settings/')
  );
  const filteredNavigation = $derived<MobileNavItem[]>(
    currentModule?.navigation?.filter((item) => !item.disabled) ?? []
  );
  const homeTarget = '/overview';
  const isHomeActive = $derived(currentPath === homeTarget || currentPath.startsWith(`${homeTarget}/`));
  const isSettingsActive = $derived(showingSettings);
  const activeModule = $derived(isHomeActive || isSettingsActive ? undefined : currentModule);

  let menuOpen = $state(false);
  let submenuOpen = $state(false);
  let railRef = $state<HTMLElement | null>(null);
  let chipRail = $state<HTMLElement | null>(null);
  let canScrollLeft = $state(false);
  let canScrollRight = $state(false);
  const railOpen = $derived(menuOpen || submenuOpen);

  function moduleIsActive(module: MobileModule, path: string): boolean {
    return (
      module.navigation.some((item) => item.href && isNavActive(path, item.href)) ||
      Boolean(module.href && isNavActive(path, module.href))
    );
  }

  function updateChipOverflow() {
    const el = chipRail;
    if (!el) {
      canScrollLeft = false;
      canScrollRight = false;
      return;
    }
    const max = el.scrollWidth - el.clientWidth;
    canScrollLeft = el.scrollLeft > 2;
    canScrollRight = max - el.scrollLeft > 2;
  }

  function closeRail() {
    menuOpen = false;
    submenuOpen = false;
  }

  function toggleMenu(event: MouseEvent) {
    event.stopPropagation();
    menuOpen = !menuOpen;
    submenuOpen = false;
  }

  function toggleSubmenu(event: MouseEvent) {
    event.stopPropagation();
    submenuOpen = !submenuOpen;
    menuOpen = false;
  }

  function handleRailKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeRail();
    }
  }

  let seenPath = $state('');
  $effect(() => {
    const path = currentPath;
    if (seenPath === path) return;
    const previous = seenPath;
    seenPath = path;
    if (previous) closeRail();
  });

  $effect(() => {
    if (!railOpen) return;
    function onPointerDown(event: PointerEvent) {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (railRef?.contains(target)) return;
      closeRail();
    }
    const timer = window.setTimeout(() => {
      window.addEventListener('pointerdown', onPointerDown, true);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pointerdown', onPointerDown, true);
    };
  });

  $effect(() => {
    void menuOpen;
    void submenuOpen;
    if (!railOpen) {
      canScrollLeft = false;
      canScrollRight = false;
      return;
    }
    const el = chipRail;
    if (!el) return;
    el.scrollLeft = 0;
    updateChipOverflow();
    const frame = requestAnimationFrame(updateChipOverflow);
    const onScroll = () => updateChipOverflow();
    el.addEventListener('scroll', onScroll, { passive: true });
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateChipOverflow) : null;
    ro?.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      el.removeEventListener('scroll', onScroll);
      ro?.disconnect();
    };
  });
</script>

<svelte:window onkeydown={handleRailKeydown} />

{#snippet navChip(item: MobileNavItem, active: boolean)}
  {#if item.action}
    <button
      type="button"
      aria-label={item.name}
      class="flex min-h-11 shrink-0 items-center gap-2 rounded-control px-3 py-2 text-xs font-semibold transition-ui motion-reduce:transition-none active:scale-[0.97] text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
      onclick={() => {
        item.action?.();
        closeRail();
      }}
    >
      <Icon name={item.icon} class="h-4 w-4 text-primary/70" />
      <span class="whitespace-nowrap">{item.name}</span>
    </button>
  {:else if item.href && !item.disabled}
    <a
      href={item.href}
      aria-current={active ? 'page' : undefined}
      class="flex min-h-11 shrink-0 items-center gap-2 rounded-control px-3 py-2 text-xs font-semibold transition-ui motion-reduce:transition-none active:scale-[0.97] {active
        ? 'bg-primary/15 text-foreground'
        : 'text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground'}"
      onclick={() => closeRail()}
    >
      <Icon name={item.icon} class="h-4 w-4 text-primary/70" />
      <span class="whitespace-nowrap">{item.name}</span>
    </a>
  {:else}
    <span
      class="flex min-h-11 shrink-0 items-center gap-2 rounded-control px-3 py-2 text-xs font-semibold text-muted-foreground"
      title={item.name}
    >
      <Icon name={item.icon} class="h-4 w-4 text-primary/70" />
      <span class="whitespace-nowrap">{item.name}</span>
    </span>
  {/if}
{/snippet}

<div
  data-slot="mobile-bottom-nav"
  class="fixed inset-x-0 bottom-0 z-40 md:hidden {className}"
>
  <div class="w-full pb-[max(env(safe-area-inset-bottom),0.5rem)] pt-1">
    <div class="surface-floating surface-shadow-xl rounded-floating" bind:this={railRef}>
      {#if railOpen}
        <div class="relative">
          <nav
            bind:this={chipRail}
            id={menuOpen ? 'mobile-bottom-nav-modules' : 'mobile-bottom-nav-subsections'}
            aria-label={menuOpen ? 'Modules' : 'Submenu'}
            class="chip-rail flex flex-nowrap items-center gap-1 overflow-x-auto overscroll-x-contain px-3 py-2"
            data-mobile-bottom-nav-rail
            onscroll={updateChipOverflow}
          >
            {#if menuOpen}
              {#each modules as module (module.id)}
                <a
                  href={module.href}
                  aria-label={module.name}
                  aria-current={activeModule?.id === module.id ? 'page' : undefined}
                  class="flex min-h-11 shrink-0 items-center gap-2 rounded-control px-3 py-2 text-xs font-semibold transition-ui motion-reduce:transition-none active:scale-[0.97] {activeModule?.id === module.id
                    ? 'bg-primary/15 text-foreground'
                    : 'text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground'}"
                  onclick={() => (menuOpen = false)}
                >
                  <Icon name={module.icon} class="h-4 w-4 text-primary/70" />
                  <span class="whitespace-nowrap">{module.name}</span>
                </a>
              {/each}
            {:else if submenuOpen}
              {#each filteredNavigation as item (`${item.name}\0${item.href ?? ''}`)}
                {@render navChip(item, Boolean(item.href && currentPath === item.href))}
              {/each}
              {#if filteredNavigation.length === 0}
                <span class="text-muted-foreground px-2 py-1 text-xs font-semibold">
                  No sections available
                </span>
              {/if}
            {/if}
          </nav>
          {#if canScrollLeft}
            <div class="chip-fade chip-fade-start" aria-hidden="true"></div>
          {/if}
          {#if canScrollRight}
            <div class="chip-fade chip-fade-end" aria-hidden="true"></div>
          {/if}
        </div>
      {/if}

      <nav
        aria-label="Primary"
        class="flex items-center justify-evenly gap-1 px-3 py-2"
        data-mobile-bottom-nav-bar
      >
        <button
          type="button"
          aria-label={activeModule ? `Menu — ${activeModule.name}` : 'Menu'}
          aria-expanded={menuOpen}
          aria-controls="mobile-bottom-nav-modules"
          onclick={toggleMenu}
          class="flex min-h-11 min-w-0 flex-1 flex-col items-center justify-center rounded-control px-2 py-2 text-xs font-semibold active:scale-[0.97] transition-ui motion-reduce:transition-none outline-none focus-visible:ring-2 focus-visible:ring-primary/30 {menuOpen || activeModule
            ? 'bg-primary/15 text-foreground'
            : 'text-muted-foreground hover:text-foreground'}"
        >
          <Icon name="menu" class="h-5 w-5 text-primary/70" />
          {#if showLabels}<span class="mt-0.5">Menu</span>{/if}
        </button>

        <button
          type="button"
          aria-label="Submenu"
          aria-expanded={submenuOpen}
          aria-controls="mobile-bottom-nav-subsections"
          onclick={toggleSubmenu}
          class="flex min-h-11 min-w-0 flex-1 flex-col items-center justify-center rounded-control px-2 py-2 text-xs font-semibold active:scale-[0.97] transition-ui motion-reduce:transition-none outline-none focus-visible:ring-2 focus-visible:ring-primary/30 {submenuOpen
            ? 'bg-primary/15 text-foreground'
            : 'text-muted-foreground hover:text-foreground'}"
        >
          <Icon name="list" class="h-5 w-5 text-primary/70" />
          {#if showLabels}<span class="mt-0.5">Submenu</span>{/if}
        </button>

        <a
          href={homeTarget}
          aria-label="Home"
          aria-current={isHomeActive ? 'page' : undefined}
          class="flex min-h-11 min-w-0 flex-1 flex-col items-center justify-center rounded-control px-2 py-2 text-xs font-semibold active:scale-[0.97] transition-ui motion-reduce:transition-none outline-none focus-visible:ring-2 focus-visible:ring-primary/30 {isHomeActive
            ? 'bg-primary/15 text-foreground'
            : 'text-muted-foreground hover:text-foreground'}"
        >
          <Icon name="home" class="h-5 w-5 text-primary/70" />
          {#if showLabels}<span class="mt-0.5">Home</span>{/if}
        </a>

        <a
          href="/settings"
          aria-label="Settings"
          aria-current={isSettingsActive ? 'page' : undefined}
          class="flex min-h-11 min-w-0 flex-1 flex-col items-center justify-center rounded-control px-2 py-2 text-xs font-semibold active:scale-[0.97] transition-ui motion-reduce:transition-none outline-none focus-visible:ring-2 focus-visible:ring-primary/30 {isSettingsActive
            ? 'bg-primary/15 text-foreground'
            : 'text-muted-foreground hover:text-foreground'}"
        >
          <Icon name="settings" class="h-5 w-5 text-primary/70" />
          {#if showLabels}<span class="mt-0.5">Settings</span>{/if}
        </a>

        <ThemeToggle
          caption={showLabels ? 'Theme' : undefined}
          class="flex h-auto min-h-11 w-auto min-w-0 flex-1 flex-col items-center justify-center rounded-control px-2 py-2 text-xs font-semibold text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/30"
        />
      </nav>
    </div>
  </div>
</div>

<style>
  .chip-rail {
    scrollbar-width: none;
    -ms-overflow-style: none;
    -webkit-overflow-scrolling: touch;
  }

  .chip-rail::-webkit-scrollbar {
    display: none;
  }

  .chip-fade {
    pointer-events: none;
    position: absolute;
    top: 0;
    bottom: 0;
    width: 1.75rem;
  }

  .chip-fade-start {
    left: 0;
    background: linear-gradient(
      to right,
      color-mix(in oklch, var(--background) 95%, transparent),
      transparent
    );
  }

  .chip-fade-end {
    right: 0;
    background: linear-gradient(
      to left,
      color-mix(in oklch, var(--background) 95%, transparent),
      transparent
    );
  }

  .chip-fade-start::after,
  .chip-fade-end::after {
    content: '';
    position: absolute;
    top: 50%;
    width: 0.4rem;
    height: 0.4rem;
    border-color: color-mix(in oklch, var(--muted-foreground) 75%, transparent);
    border-style: solid;
    border-width: 0 0 1.5px 1.5px;
  }

  .chip-fade-start::after {
    left: 0.4rem;
    transform: translateY(-50%) rotate(45deg);
  }

  .chip-fade-end::after {
    right: 0.4rem;
    transform: translateY(-50%) rotate(-135deg);
  }
</style>
