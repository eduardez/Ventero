<!-- File: src/routes/+layout.svelte
 * Purpose: Root layout — app.css, TanStack Query provider, dark-mode class bootstrap.
 * Backlinks: src/routes/(dashboard)/+layout.svelte, all pages
 * Last: 2025-12-30 -->
<script lang="ts">
  import '../app.css';
  import { QueryClient, QueryClientProvider } from '@tanstack/svelte-query';
  import type { Snippet } from 'svelte';
  let { children }: { children?: Snippet } = $props();
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: 1, staleTime: 10_000, refetchOnWindowFocus: false },
    },
  });
</script>
<QueryClientProvider {client}>
  {@render children?.()}
</QueryClientProvider>
