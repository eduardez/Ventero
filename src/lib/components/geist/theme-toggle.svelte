<!-- File: src/lib/components/geist/theme-toggle.svelte
 * Purpose: Three-state theme control (system → light → dark), persisted as ventero-theme and applied as .light on html (dark editorial is the default).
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
      'nav-tip transition-ui inline-flex h-9 w-9 items-center justify-center rounded-control text-muted-foreground hover:bg-foreground/10 hover:text-foreground'
  );

  let mode = $state<Mode>('system');

  function apply(next: Mode) {
    const light = next === 'light';
    document.documentElement.classList.toggle('light', light);
  }

  onMount(() => {
    const stored = localStorage.getItem(STORAGE_KEY);
    mode = ORDER.includes(stored as Mode) ? (stored as Mode) : 'system';
    apply(mode);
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
  data-tip={caption ? undefined : `Theme: ${LABELS[mode]}`}
>
  <Icon name={ICONS[mode]} class={caption ? 'h-5 w-5 text-primary/70' : 'h-[18px] w-[18px]'} />
  {#if caption}<span class="mt-0.5">{caption}</span>{/if}
</button>
