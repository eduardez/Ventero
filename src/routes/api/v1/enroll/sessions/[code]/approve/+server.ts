/**
 * File: src/routes/api/v1/enroll/sessions/[code]/approve/+server.ts
 * Purpose: Admin approves a pending enrollment (creates the worker as
 *          PENDING_APPROVAL and binds the session to it).
 * Backlinks: src/lib/server/nodes/service.ts
 * Last: 2025-12-31
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireCap } from '$lib/server/jobs/service';
import { recordAudit } from '$lib/server/audit/record';
import { approveEnrollment, parseApproveInput } from '$lib/server/nodes/service';

export const POST: RequestHandler = async (event) => {
  const session = requireCap(event, 'workers:manage');
  let body: unknown = {};
  try {
    const raw = await event.request.text();
    body = raw ? JSON.parse(raw) : {};
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const input = parseApproveInput(body);
  const result = await approveEnrollment(event.params.code, session.userId, {
    ...input,
    owner_discord_user_id: input.owner_discord_user_id ?? null,
  });
  await recordAudit({
    event_type: 'node.enrollment_approved',
    user_id: session.userId,
    job_attempt_id: result.worker_id,
    detail: { code: event.params.code, worker_id: result.worker_id, trust_profile: input.trust_profile },
  });
  return json(result);
};
