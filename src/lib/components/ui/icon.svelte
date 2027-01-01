<!-- File: src/lib/components/ui/icon.svelte
 * Purpose: Minimal inline SVG icon set for the dashboard navigation and actions.
 * Backlinks: sidebar, mobile-nav, pages, empty states
 -->
<script lang="ts">
  let { name = 'dot', class: className = 'h-4 w-4' }: { name?: string; class?: string } = $props();
  const paths: Record<string, string> = {
    overview: 'M3 13h8V3H3v10Zm10 8h8V11h-8v10ZM3 21h8v-6H3v6Zm10-18v6h8V3h-8Z',
    workers: 'M4 4h16v6H4V4Zm0 10h16v6H4v-6Zm4-7h.01M8 17h.01',
    jobs: 'M4 7h16v13H4V7Zm4 0V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M4 12h16',
    queues: 'M4 6h16M4 12h16M4 18h10',
    integrations: 'M9 3v4M15 3v4M7 7h10v4a5 5 0 0 1-10 0V7Zm5 9v5',
    settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm7.4-3a7.4 7.4 0 0 0-.1-1.2l2-1.5-2-3.5-2.4 1a7.6 7.6 0 0 0-2-1.2L14.5 3h-5l-.4 2.6a7.6 7.6 0 0 0-2 1.2l-2.4-1-2 3.5 2 1.5a7.4 7.4 0 0 0 0 2.4l-2 1.5 2 3.5 2.4-1a7.6 7.6 0 0 0 2 1.2l.4 2.6h5l.4-2.6a7.6 7.6 0 0 0 2-1.2l2.4 1 2-3.5-2-1.5c.1-.4.1-.8.1-1.2Z',
    users: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm13 10v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75',
    audit: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Zm-3-10 2 2 4-4',
    playground: 'm4 17 6-6-6-6M12 19h8',
    sun: 'M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10Zm0-15v2m0 18v-2M4.2 4.2l1.4 1.4m12.8 12.8 1.4 1.4M2 12h2m16 0h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4',
    moon: 'M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8Z',
    monitor: 'M3 4h18v12H3V4Zm6 16h6m-3-4v4',
    home: 'M3 11 12 3l9 8v10h-6v-6H9v6H3V11Z',
    chevron: 'm9 6 6 6-6 6',
    pin: 'M12 17v5M7 4h10l-1 7 3 3H5l3-3-1-7Z',
    menu: 'M4 7h16M4 12h16M4 17h16',
    list: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
    play: 'm6 3 14 9-14 9V3Z',
    refresh: 'M21 12a9 9 0 0 1-15 6.7L3 16m0 0v5m0-5h5M3 12a9 9 0 0 1 15-6.7L21 8m0 0V3m0 5h-5',
    plus: 'M12 5v14M5 12h14',
    x: 'M18 6 6 18M6 6l12 12',
    dot: 'M12 12h.01',
  };
</script>
<svg class={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d={paths[name] ?? paths.dot} />
</svg>
