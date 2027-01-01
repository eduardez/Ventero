<!-- File: src/lib/components/ui/badge.svelte
 * Purpose: Compact pill badge with semantic soft-wash tones.
 * Backlinks: jobs, workers, audit, integrations, users pages
 -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  let {
    tone = 'default',
    variant = '',
    dot = false,
    class: className = '',
    children,
  }: {
    tone?: 'default' | 'success' | 'warning' | 'danger' | 'info' | 'muted';
    variant?: string;
    dot?: boolean;
    class?: string;
    children?: Snippet;
  } = $props();
  const effective = $derived(variant || tone);
  const tones: Record<string, string> = {
    default: 'bg-primary/12 text-primary',
    secondary: 'bg-muted text-muted-foreground',
    outline: 'border border-border/60 text-foreground',
    success: 'bg-success/12 text-success',
    warning: 'bg-warning/16 text-warning-foreground',
    danger: 'bg-destructive/12 text-destructive',
    info: 'bg-primary/12 text-primary',
    muted: 'bg-muted text-muted-foreground',
  };
</script>
<span class={'inline-flex h-[1.375rem] items-center gap-1.5 rounded-pill px-2 text-xs font-medium ' + (tones[effective] ?? tones.default) + ' ' + className}>
  {#if dot}<span class="status-mark"></span>{/if}
  {@render children?.()}
</span>
