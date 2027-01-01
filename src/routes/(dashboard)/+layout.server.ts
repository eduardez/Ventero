/** File: src/routes/(dashboard)/+layout.server.ts
 * Purpose: Dashboard layout server load — exposes session role/name to the shell.
 * Backlinks: src/lib/server/auth/session.ts, src/routes/(dashboard)/+layout.svelte
 * Last: 2025-12-30 */
import { redirect } from '@sveltejs/kit';
import type { LayoutServerLoad } from './$types';
import { resolveSession } from '$lib/server/auth/rbac';

export const load: LayoutServerLoad = (event) => {
  const session = resolveSession(event);
  if (!session) redirect(302, '/login');
  return {
    user: { username: session.username, role: session.role, roles: session.roles ?? [session.role] },
  };
};
