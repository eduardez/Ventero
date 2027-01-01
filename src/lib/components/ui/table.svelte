<!-- File: src/lib/components/ui/table.svelte
 * Purpose: Table shell primitive with overflow, token borders and quiet row hover.
 * Backlinks: workers, jobs, users, audit, settings, queues pages
 -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  let { children, class: className = '' }: { children?: Snippet; class?: string } = $props();
</script>
<div class={'surface-card w-full ' + className}>
  <div class="overflow-x-auto rounded-[inherit]">
    <table class="w-full caption-bottom text-sm [&_th]:h-10 [&_th]:border-b [&_th]:border-foreground/10 [&_th]:px-4 [&_th]:text-left [&_th]:align-middle [&_th]:text-xs [&_th]:font-medium [&_th]:text-muted-foreground [&_td]:border-t [&_td]:border-foreground/[0.08] [&_td]:px-4 [&_td]:py-3 [&_tbody_tr]:transition-colors [&_tbody_tr]:duration-200 [&_tbody_tr:hover]:bg-foreground/[0.05] motion-reduce:[&_tbody_tr]:transition-none">
      {@render children?.()}
    </table>
  </div>
</div>
