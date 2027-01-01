<!-- File: src/lib/components/ui/toast.svelte
 * Purpose: Global toast viewport and exported toast() helper via Svelte store.
 * Backlinks: all dashboard pages
 -->
<script module lang="ts">
  import { writable } from 'svelte/store';
  import Icon from './icon.svelte';
  export type ToastTone = 'info' | 'success' | 'error';
  export interface ToastItem { id: number; message: string; tone: ToastTone; }
  let nextId = 1;
  export const toasts = writable<ToastItem[]>([]);
  export function toast(message: string, tone: ToastTone = 'info') {
    const id = nextId++;
    toasts.update((items) => [...items, { id, message, tone }]);
    setTimeout(() => toasts.update((items) => items.filter((item) => item.id !== id)), 4500);
  }
</script>
<script lang="ts">
  function remove(id: number) { toasts.update((items) => items.filter((item) => item.id !== id)); }
  const toneClass: Record<string, string> = {
    info: 'border-primary/40',
    success: 'border-success/40',
    error: 'border-destructive/40',
  };
</script>
<div class="fixed bottom-4 right-4 z-[60] flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2" aria-live="polite">
  {#each $toasts as item (item.id)}
    <div class={'surface-shadow-md glass-popover flex items-start justify-between gap-3 rounded-card border p-3 text-sm ' + toneClass[item.tone]}>
      <span>{item.message}</span>
      <button type="button" class="transition-ui shrink-0 text-muted-foreground hover:text-foreground motion-reduce:transition-none" aria-label="Dismiss" onclick={() => remove(item.id)}>
        <Icon name="x" class="h-3.5 w-3.5" />
      </button>
    </div>
  {/each}
</div>
