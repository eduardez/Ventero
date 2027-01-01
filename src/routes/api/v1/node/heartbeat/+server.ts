/**
 * File: src/routes/api/v1/node/heartbeat/+server.ts
 * Purpose: mTLS node heartbeat — bounded 8 KiB, 6/min per node, updates only
 *          the caller's worker row (last contact, local_state, capacity).
 * Backlinks: src/lib/server/nodes/{auth,service}.ts
 * Last: 2025-12-31
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireNodeCert } from '$lib/server/nodes/auth';
import {
  HEARTBEAT_MAX_BYTES,
  HEARTBEAT_RATE_LIMIT,
  applyHeartbeat,
  checkRateLimit,
  parseHeartbeat,
} from '$lib/server/nodes/service';

export const POST: RequestHandler = async (event) => {
  const node = await requireNodeCert(event);
  if (!checkRateLimit(`heartbeat:${node.workerId}`, HEARTBEAT_RATE_LIMIT)) {
    throw error(429, 'heartbeat rate limit exceeded');
  }
  const raw = await event.request.text();
  if (raw.length > HEARTBEAT_MAX_BYTES) throw error(413, 'heartbeat too large');
  let body: unknown;
  try {
    body = JSON.parse(raw || '{}');
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const input = parseHeartbeat(body);
  const result = await applyHeartbeat(node.workerId, input);
  return json(result);
};
