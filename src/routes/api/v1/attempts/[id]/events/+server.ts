/**
 * File: src/routes/api/v1/attempts/[id]/events/+server.ts
 * Purpose: mTLS node telemetry batch for one attempt — deduplicated metric
 *          events + transactional outbox rows. Attempt must belong to the
 *          calling node; bounded batch size.
 * Backlinks: src/lib/server/attempts/telemetry.ts
 * Last: 2025-12-31
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireNodeCert } from '$lib/server/nodes/auth';
import { attemptForWorker } from '$lib/server/attempts/service';
import { ingestEvents, parseEvents, MAX_EVENTS_BYTES } from '$lib/server/attempts/telemetry';

export const POST: RequestHandler = async (event) => {
  const node = await requireNodeCert(event);
  await attemptForWorker(node.workerId, event.params.id);
  const raw = await event.request.text();
  if (Buffer.byteLength(raw) > MAX_EVENTS_BYTES) throw error(413, 'events batch exceeds 64 KiB');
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
