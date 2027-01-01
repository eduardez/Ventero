<!-- File: src/lib/components/geist/theme-toggle.svelte
 * Purpose: Three-state theme control (system → light → dark), persisted as ventero-theme and applied as .dark on html.
 * Backlinks: src/app.html (early script), src/lib/nav.ts, src/lib/components/aspa/layout-shell.svelte
 -->
<script lang="ts">
  import { onMount } from 'svelte';
  import Icon from '$lib/components/ui/icon.svelte';

  type Mode = 'system' | 'light' | 'dark';
  const STORAGE_KEY = 'ventero-theme';
  const ORDER: Mode[] = ['system', 'light', 'dark'];
  const LABELS: Record<Mode, string> = { system: 'System', light: 'Light', dark: 'Dark' };
  const ICONS: Record<Mode, string> = { system: 'monitor', light: 'sun', dark: 'moon' };

  let { caption = '', class: className = '' }: { caption?: string; class?: string } = $props();
  const buttonClass = $derived(
    className ||
      'transition-ui inline-flex h-9 w-9 items-center justify-center rounded-control text-muted-foreground hover:bg-muted/60 hover:text-foreground'
  );

  let mode = $state<Mode>('system');
  let media: MediaQueryList | null = null;

  function apply(next: Mode) {
    const dark = next === 'dark' || (next === 'system' && media?.matches === true);
    document.documentElement.classList.toggle('dark', dark);
  }

  function onSystemChange() {
    if (mode === 'system') apply('system');
  }

  onMount(() => {
    media = window.matchMedia('(prefers-color-scheme: dark)');
    const stored = localStorage.getItem(STORAGE_KEY);
    mode = ORDER.includes(stored as Mode) ? (stored as Mode) : 'system';
    apply(mode);
    media.addEventListener('change', onSystemChange);
    return () => media?.removeEventListener('change', onSystemChange);
  });

  function cycle() {
    mode = ORDER[(ORDER.indexOf(mode) + 1) % ORDER.length];
    localStorage.setItem(STORAGE_KEY, mode);
    apply(mode);
  }
</script>

<button
  type="button"
  onclick={cycle}
  class={buttonClass}
  aria-label={`Theme: ${LABELS[mode]}`}
  title={`Theme: ${LABELS[mode]}`}
>
  <Icon name={ICONS[mode]} class={caption ? 'h-5 w-5 text-primary/70' : 'h-[18px] w-[18px]'} />
  {#if caption}<span class="mt-0.5">{caption}</span>{/if}
</button>
