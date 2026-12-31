<!-- File: src/lib/components/ui/badge.svelte
 * Purpose: Compact status badge primitive with semantic tones.
 * Backlinks: jobs, workers, audit, integrations pages
 * Last: 2025-12-30 -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  let {
    tone = 'default',
    variant = '',
    class: className = '',
    children,
  }: {
    tone?: 'default' | 'success' | 'warning' | 'danger' | 'info' | 'muted';
    variant?: string;
    class?: string;
    children?: Snippet;
  } = $props();
  const effective = $derived(variant || tone);
  const tones: Record<string, string> = {
    default: 'border-transparent bg-primary text-primary-foreground',
    secondary: 'border-transparent bg-secondary text-secondary-foreground',
    outline: 'border-border text-foreground',
    success: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
    warning: 'border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400',
    danger: 'border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400',
    destructive: 'border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400',
    info: 'border-sky-500/30 bg-sky-500/10 text-sky-600 dark:text-sky-400',
    muted: 'border-border bg-muted text-muted-foreground',
  };
</script>
<span class={'inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ' + (tones[effective] ?? tones.default) + ' ' + className}>
  {@render children?.()}
</span>
