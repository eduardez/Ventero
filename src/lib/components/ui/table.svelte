<!-- File: src/lib/components/ui/table.svelte
 * Purpose: Table shell primitive with horizontal overflow and token styling.
 * Backlinks: workers, jobs, users, audit pages
 * Last: 2025-12-30 -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  let { children, class: className = '' }: { children?: Snippet; class?: string } = $props();
</script>
<div class={'w-full overflow-x-auto rounded-lg border ' + className}>
  <table class="w-full caption-bottom text-sm [&_th]:h-10 [&_th]:px-3 [&_th]:text-left [&_th]:align-middle [&_th]:text-xs [&_th]:font-medium [&_th]:text-muted-foreground [&_td]:border-t [&_td]:px-3 [&_td]:py-2 [&_tr:hover]:bg-muted/40">
    {@render children?.()}
  </table>
</div>
