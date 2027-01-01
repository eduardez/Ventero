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
    default: 'border border-primary/30 bg-primary/12 text-primary',
    secondary: 'border border-foreground/10 bg-foreground/[0.06] text-muted-foreground',
    outline: 'border border-foreground/15 text-foreground',
    success: 'border border-success/30 bg-success/12 text-success',
    warning: 'border border-warning/30 bg-warning/14 text-warning',
    danger: 'border border-destructive/30 bg-destructive/12 text-destructive',
    info: 'border border-primary/30 bg-primary/12 text-primary',
    muted: 'border border-foreground/10 bg-foreground/[0.06] text-muted-foreground',
  };
</script>
<span class={'inline-flex h-[1.375rem] items-center gap-1.5 rounded-pill px-2 text-xs font-medium ' + (tones[effective] ?? tones.default) + ' ' + className}>
  {#if dot}<span class="status-mark"></span>{/if}
  {@render children?.()}
</span>
