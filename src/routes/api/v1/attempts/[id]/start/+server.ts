/**
 * File: src/routes/api/v1/attempts/[id]/start/+server.ts
 * Purpose: mTLS node confirms an OFFERED attempt (generation-fenced): marks it
 *          RUNNING, the job RUNNING, the worker BUSY and returns the lease.
 * Backlinks: src/lib/server/attempts/service.ts
 * Last: 2025-12-31
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireNodeCert } from '$lib/server/nodes/auth';
import { startAttempt } from '$lib/server/attempts/service';

export const POST: RequestHandler = async (event) => {
  const node = await requireNodeCert(event);
  let body: Record<string, unknown>;
  try {
    body = (await event.request.json()) as Record<string, unknown>;
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const generation = typeof body.generation === 'number' && Number.isInteger(body.generation) ? body.generation : 0;
  if (generation < 1) throw error(422, 'generation is required');
  const result = await startAttempt(node.workerId, event.params.id, { generation });
  return json(result);
};
