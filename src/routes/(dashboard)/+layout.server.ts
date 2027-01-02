/** File: src/routes/(dashboard)/+layout.server.ts
 * Purpose: Dashboard layout server load — exposes session role/name to the shell.
 * Backlinks: src/lib/server/auth/session.ts, src/routes/(dashboard)/+layout.svelte
 * Last: 2025-12-30 */
import { error, redirect } from '@sveltejs/kit';
import type { LayoutServerLoad } from './$types';
import { resolveSession } from '$lib/server/auth/rbac';

export const load: LayoutServerLoad = (event) => {
  const session = resolveSession(event);
  if (!session) redirect(302, '/login');
  // Dashboard authority is env-allowlist-only; execution roles never imply it.
  if (session.role !== 'admin') throw error(403, 'Dashboard access requires an allowlisted admin identity');
  return {
    user: { username: session.username, role: session.role, roles: session.roles ?? [session.role] },
  };
};
