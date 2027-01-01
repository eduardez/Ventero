<!-- File: src/lib/components/ui/empty.svelte
 * Purpose: Empty-state primitive with quiet icon tile and optional action snippet.
 * Backlinks: dashboard list pages
 -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import Icon from './icon.svelte';
  let {
    title = 'Nothing here yet',
    description = '',
    icon = 'dot',
    action,
    children,
  }: { title?: string; description?: string; icon?: string; action?: Snippet; children?: Snippet } = $props();
</script>
<div class="flex flex-col items-center justify-center p-8 text-center">
  <span class="mb-3 flex h-10 w-10 items-center justify-center rounded-control border border-foreground/10 bg-foreground/[0.05] text-muted-foreground">
    <Icon name={icon} class="h-4 w-4" />
  </span>
  <h3 class="text-sm font-medium">{title}</h3>
  {#if description}<p class="mt-1 max-w-md text-xs text-muted-foreground">{description}</p>{/if}
  {#if action}<div class="mt-4">{@render action()}</div>{/if}
  {#if children}{@render children()}{/if}
</div>
