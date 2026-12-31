<!-- File: src/routes/(dashboard)/+layout.svelte
 * Purpose: Dashboard shell layout with sidebar, header and theme toggle.
 * Backlinks: src/routes/(dashboard)/+layout.server.ts, src/lib/components/aspa/layout-shell.svelte
 * Last: 2025-12-30 -->
<script lang="ts">
  import LayoutShell from '$lib/components/aspa/layout-shell.svelte';
  let { data, children } = $props();
</script>
<LayoutShell user={data.user ? `${data.user.username} (${data.user.role})` : ''}>
  {@render children()}
</LayoutShell>
