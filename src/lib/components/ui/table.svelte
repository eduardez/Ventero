<!-- File: src/lib/components/ui/table.svelte
 * Purpose: Table shell primitive with overflow, token borders and quiet row hover.
 * Backlinks: workers, jobs, users, audit, settings, queues pages
 -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  let { children, class: className = '' }: { children?: Snippet; class?: string } = $props();
</script>
<div class={'surface-card w-full overflow-x-auto ' + className}>
  <table class="w-full caption-bottom text-sm [&_th]:h-9 [&_th]:bg-muted/50 [&_th]:px-3 [&_th]:text-left [&_th]:align-middle [&_th]:text-xs [&_th]:font-medium [&_th]:text-muted-foreground [&_td]:border-t [&_td]:border-border/60 [&_td]:px-3 [&_td]:py-2.5 [&_tbody_tr]:transition-colors [&_tbody_tr]:duration-200 [&_tbody_tr:hover]:bg-muted/40 motion-reduce:[&_tbody_tr]:transition-none">
    {@render children?.()}
  </table>
</div>
