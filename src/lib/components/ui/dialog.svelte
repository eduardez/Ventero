<!-- File: src/lib/components/ui/dialog.svelte
 * Purpose: Accessible modal dialog primitive with bindable open state, focus trap and focus restore.
 * Backlinks: jobs, workers, settings, users, playground destructive confirmations
 -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import Icon from './icon.svelte';
  let {
    open = $bindable(false),
    title = '',
    onclose,
    children,
    footer,
  }: { open?: boolean; title?: string; onclose?: () => void; children?: Snippet; footer?: Snippet } = $props();

  let panel = $state<HTMLDivElement | null>(null);
  let trigger: HTMLElement | null = null;

  const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

  function focusables(): HTMLElement[] {
    return panel ? Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)) : [];
  }

  function close() {
    open = false;
    onclose?.();
  }

  function onkeydown(event: KeyboardEvent) {
    if (!open) return;
    if (event.key === 'Escape') {
      close();
      return;
    }
    if (event.key !== 'Tab') return;
    const items = focusables();
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  $effect(() => {
    if (open) {
      trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      queueMicrotask(() => focusables()[0]?.focus());
    } else if (trigger) {
      const target = trigger;
      trigger = null;
      target.focus();
    }
  });
</script>
<svelte:window onkeydown={onkeydown} />
{#if open}
  <div class="transition-ui-slow fixed inset-0 z-50 flex items-center justify-center bg-overlay p-4 motion-reduce:transition-none" role="presentation" onclick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div bind:this={panel} class="surface-shadow-xl border-gradient glass-popover max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-modal p-6 text-popover-foreground" role="dialog" aria-modal="true" aria-label={title}>
      <div class="mb-4 flex items-start justify-between gap-4">
        <h2 class="font-display text-lg font-semibold tracking-tight">{title}</h2>
        <button type="button" class="transition-ui inline-flex h-8 w-8 items-center justify-center rounded-control text-muted-foreground hover:bg-foreground/10 hover:text-foreground motion-reduce:transition-none" aria-label="Close" onclick={close}>
          <Icon name="x" class="h-4 w-4" />
        </button>
      </div>
      <div class="text-sm">{@render children?.()}</div>
      {#if footer}<div class="mt-6 flex justify-end gap-2">{@render footer()}</div>{/if}
    </div>
  </div>
{/if}
