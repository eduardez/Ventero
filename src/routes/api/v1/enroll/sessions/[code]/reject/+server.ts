/**
 * File: src/routes/api/v1/enroll/sessions/[code]/reject/+server.ts
 * Purpose: Admin rejects a pending enrollment session (expires it immediately).
 * Backlinks: src/lib/server/nodes/service.ts
 * Last: 2025-12-31
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireCap } from '$lib/server/jobs/service';
import { recordAudit } from '$lib/server/audit/record';
import { rejectEnrollment } from '$lib/server/nodes/service';

export const POST: RequestHandler = async (event) => {
  const session = requireCap(event, 'workers:manage');
  const result = await rejectEnrollment(event.params.code);
  await recordAudit({
    event_type: 'node.enrollment_rejected',
    user_id: session.userId,
    detail: { code: event.params.code },
  });
  return json(result);
};
