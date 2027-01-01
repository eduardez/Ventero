/**
 * File: src/routes/api/v1/enroll/sessions/+server.ts
 * Purpose: Admin list of pending enrollment sessions (hostname, GPU count,
 *          key fingerprint prefix, expiry) for the approval UI.
 * Backlinks: src/lib/server/nodes/service.ts
 * Last: 2025-12-31
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireCap } from '$lib/server/jobs/service';
import { listPendingEnrollments } from '$lib/server/nodes/service';

export const GET: RequestHandler = async (event) => {
  requireCap(event, 'workers:manage');
  return json({ enrollments: await listPendingEnrollments() });
};
