/**
 * File: src/routes/(dashboard)/jobs/new/+page.server.ts
 * Purpose: Route guard for the admin-only web launch wizard. Researchers and
 *          reviewers have no web launch path; they receive 403 before the
 *          wizard renders, matching `POST /api/v1/jobs`.
 * Backlinks: src/routes/(dashboard)/jobs/new/+page.svelte,
 *            src/routes/api/v1/jobs/+server.ts, src/lib/schemas/domain.ts
 * Last: 2027-01-01
 */

import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { resolveSession } from '$lib/server/auth/rbac';
import { hasCapability } from '$lib/server/auth/rbac';

export const load: PageServerLoad = (event) => {
  const session = resolveSession(event);
  if (!session) throw error(401, 'Authentication required');
  if (!hasCapability(session.role, 'jobs:launch:admin')) {
    throw error(403, 'Missing capability: jobs:launch:admin');
  }
  return {};
};
