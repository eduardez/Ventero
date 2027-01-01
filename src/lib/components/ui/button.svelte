<!-- File: src/lib/components/ui/button.svelte
 * Purpose: Button primitive with shadcn-style variants, sizes and optional href rendering.
 * Backlinks: all dashboard pages and dialogs
 -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import { cn } from '$lib/utils';
  let {
    variant = 'default',
    size = 'default',
    type = 'button',
    href = '',
    disabled = false,
    class: className = '',
    onclick,
    children,
  }: {
    variant?: 'default' | 'secondary' | 'outline' | 'ghost' | 'destructive' | 'link';
    size?: 'xs' | 'sm' | 'default' | 'lg' | 'icon';
    type?: 'button' | 'submit' | 'reset';
    href?: string;
    disabled?: boolean;
    class?: string;
    onclick?: (event: MouseEvent) => void;
    children?: Snippet;
  } = $props();
  const variants: Record<string, string> = {
    default: 'bg-primary text-primary-foreground hover:bg-primary/90',
    secondary: 'bg-secondary text-secondary-foreground hover:bg-secondary/80',
    outline: 'border border-border/60 bg-background hover:bg-muted/60 hover:text-foreground',
    ghost: 'hover:bg-muted/60 hover:text-foreground',
    destructive: 'bg-destructive-soft text-destructive hover:bg-destructive/20',
    link: 'text-primary underline-offset-4 hover:underline',
  };
  const sizes: Record<string, string> = {
    xs: 'h-6 rounded-control px-2 text-xs',
    sm: 'h-8 rounded-control px-3 text-xs',
    default: 'h-9 rounded-control px-4 py-2',
    lg: 'h-10 rounded-control px-6',
    icon: 'h-9 w-9 rounded-control',
  };
  const classes = $derived(
    cn(
      'transition-ui inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-control text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none',
      variants[variant],
      sizes[size],
      className
    )
  );
</script>

{#if href}
  <a {href} class={classes} {onclick}>{@render children?.()}</a>
{:else}
  <button {type} {disabled} {onclick} class={classes}>{@render children?.()}</button>
{/if}
