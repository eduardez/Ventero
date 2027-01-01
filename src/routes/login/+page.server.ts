/** File: src/routes/login/+page.server.ts
 * Purpose: Login route load — redirects to the dashboard when dev auto-admin fallback is active.
 * Backlinks: src/lib/server/auth/dev-admin.ts, src/routes/login/+page.svelte
 */
import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { devAdminEnabled } from '$lib/server/auth/dev-admin';

export const load: PageServerLoad = () => {
  if (devAdminEnabled()) redirect(302, '/overview');
  return { devAdmin: false };
};
