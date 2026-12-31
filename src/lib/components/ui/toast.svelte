<!-- File: src/lib/components/ui/toast.svelte
 * Purpose: Global toast viewport and exported toast() helper via Svelte store.
 * Backlinks: all dashboard pages
 * Last: 2025-12-30 -->
<script module lang="ts">
  import { writable } from 'svelte/store';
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
    info: 'border-sky-500/40 bg-card',
    success: 'border-emerald-500/40 bg-card',
    error: 'border-red-500/50 bg-card',
  };
</script>
<div class="fixed bottom-4 right-4 z-[60] flex w-80 flex-col gap-2" aria-live="polite">
  {#each $toasts as item (item.id)}
    <div class={'flex items-start justify-between gap-3 rounded-md border p-3 text-sm shadow-lg ' + toneClass[item.tone]}>
      <span>{item.message}</span>
      <button type="button" class="text-muted-foreground hover:text-foreground" aria-label="Dismiss" onclick={() => remove(item.id)}>✕</button>
    </div>
  {/each}
</div>
