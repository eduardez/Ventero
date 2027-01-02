/**
 * File: src/routes/api/v1/attempts/[id]/events/+server.ts
 * Purpose: RFC 9421 signed node telemetry batch for one attempt — deduplicated
 *          metric events + transactional outbox rows. Attempt must belong to
 *          the calling node; bounded batch size.
 * Backlinks: src/lib/server/attempts/telemetry.ts
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireNodeSignature } from '$lib/server/nodes/auth';
import { attemptForWorker } from '$lib/server/attempts/service';
import { ingestEvents, parseEvents, MAX_EVENTS_BYTES } from '$lib/server/attempts/telemetry';

export const POST: RequestHandler = async (event) => {
  const { node, body: raw } = await requireNodeSignature(event, { maxBodyBytes: MAX_EVENTS_BYTES });
  await attemptForWorker(node.workerId, event.params.id);
  let body: unknown;
  try {
    body = JSON.parse(raw || '{}');
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const events = parseEvents(body);
  const result = await ingestEvents(event.params.id, events);
  return json(result, { status: 202 });
};
