/**
 * File: src/routes/api/v1/node/heartbeat/+server.ts
 * Purpose: RFC 9421 signed node heartbeat — bounded 8 KiB, 6/min per node,
 *          updates only the caller's worker row (last contact, local_state,
 *          capacity).
 * Backlinks: src/lib/server/nodes/{auth,service}.ts
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireNodeSignature } from '$lib/server/nodes/auth';
import {
  HEARTBEAT_MAX_BYTES,
  HEARTBEAT_RATE_LIMIT,
  applyHeartbeat,
  checkRateLimit,
  parseHeartbeat,
} from '$lib/server/nodes/service';

export const POST: RequestHandler = async (event) => {
  const { node, body: raw } = await requireNodeSignature(event, { maxBodyBytes: HEARTBEAT_MAX_BYTES });
  if (!checkRateLimit(`heartbeat:${node.workerId}`, HEARTBEAT_RATE_LIMIT)) {
    throw error(429, 'heartbeat rate limit exceeded');
  }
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
