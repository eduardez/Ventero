<!-- File: src/lib/components/geist/theme-toggle.svelte
 * Purpose: Light/dark theme toggle persisting choice and respecting prefers-color-scheme.
 * Backlinks: src/routes/(dashboard)/+layout.svelte
 * Last: 2025-12-30 -->
<script lang="ts">
  import { onMount } from 'svelte';
  import Icon from '$lib/components/ui/icon.svelte';
  let theme = $state<'light' | 'dark'>('light');
  onMount(() => {
    const stored = localStorage.getItem('ventero-theme');
    const dark = stored ? stored === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
    theme = dark ? 'dark' : 'light';
    document.documentElement.classList.toggle('dark', dark);
  });
  function toggle() {
    theme = theme === 'dark' ? 'light' : 'dark';
    document.documentElement.classList.toggle('dark', theme === 'dark');
    localStorage.setItem('ventero-theme', theme);
  }
</script>
<button type="button" onclick={toggle} class="inline-flex h-9 w-9 items-center justify-center rounded-md border text-muted-foreground hover:bg-accent hover:text-foreground" aria-label="Toggle theme" title="Toggle theme">
  <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
</button>
