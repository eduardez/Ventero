<!-- File: src/lib/components/aspa/page-header.svelte
 * Purpose: Sticky-capable page title row with actions and optional meta snippet (no subtitle prose).
 * Backlinks: all dashboard pages
 -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  let {
    title,
    description = '',
    meta,
    actions,
  }: { title: string; description?: string; meta?: Snippet; actions?: Snippet } = $props();
</script>

<header class="page-header">
  <div class="page-header__lead">
    <h1 class="page-title">{title}</h1>
  </div>
  {#if actions}<div class="page-actions">{@render actions()}</div>{/if}
  {#if meta || description}
    <div class="page-meta">
      {#if meta}{@render meta()}{:else if description}<p>{description}</p>{/if}
    </div>
  {/if}
</header>
