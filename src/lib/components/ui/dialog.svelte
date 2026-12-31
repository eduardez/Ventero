<!-- File: src/lib/components/ui/dialog.svelte
 * Purpose: Accessible modal dialog primitive with bindable open state and close callback.
 * Backlinks: jobs, workers, settings, playground destructive confirmations
 * Last: 2025-12-30 -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  let {
    open = $bindable(false),
    title = '',
    onclose,
    children,
    footer,
  }: { open?: boolean; title?: string; onclose?: () => void; children?: Snippet; footer?: Snippet } = $props();
  function close() { open = false; onclose?.(); }
  function onkeydown(event: KeyboardEvent) { if (open && event.key === 'Escape') close(); }
</script>
<svelte:window onkeydown={onkeydown} />
{#if open}
  <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="presentation" onclick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div class="max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-lg border bg-card p-6 text-card-foreground shadow-lg" role="dialog" aria-modal="true" aria-label={title}>
      <div class="mb-4 flex items-start justify-between gap-4">
        <h2 class="text-lg font-semibold">{title}</h2>
        <button type="button" class="text-muted-foreground hover:text-foreground" aria-label="Close" onclick={close}>✕</button>
      </div>
      <div class="text-sm">{@render children?.()}</div>
      {#if footer}<div class="mt-6 flex justify-end gap-2">{@render footer()}</div>{/if}
    </div>
  </div>
{/if}
