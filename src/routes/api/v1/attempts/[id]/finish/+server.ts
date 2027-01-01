/**
 * File: src/routes/api/v1/attempts/[id]/finish/+server.ts
 * Purpose: mTLS node closes an attempt (FINISHED/FAILED/CANCELLED), freeing
 *          the reservation, the worker and the job; idempotent by generation.
 * Backlinks: src/lib/server/attempts/telemetry.ts
 * Last: 2025-12-31
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireNodeCert } from '$lib/server/nodes/auth';
import { finishAttempt } from '$lib/server/attempts/telemetry';

const OUTCOMES: Record<string, boolean> = { FINISHED: true, FAILED: true, CANCELLED: true };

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
  const outcome = typeof body.outcome === 'string' ? body.outcome : '';
  if (!OUTCOMES[outcome]) throw error(422, 'outcome must be FINISHED, FAILED or CANCELLED');
  const exitCode = typeof body.exit_code === 'number' && Number.isInteger(body.exit_code) ? body.exit_code : null;
  const err = typeof body.error === 'string' ? body.error.slice(0, 500) : null;
  const summary =
    body.summary && typeof body.summary === 'object' && !Array.isArray(body.summary)
      ? (body.summary as Record<string, unknown>)
      : null;
  const hashes =
    body.hashes && typeof body.hashes === 'object' && !Array.isArray(body.hashes)
      ? (body.hashes as Record<string, string>)
      : null;
  const result = await finishAttempt(node.workerId, event.params.id, {
    generation,
    outcome: outcome as 'FINISHED' | 'FAILED' | 'CANCELLED',
    exit_code: exitCode,
    error: err,
    summary,
    hashes,
  });
  return json(result);
};
