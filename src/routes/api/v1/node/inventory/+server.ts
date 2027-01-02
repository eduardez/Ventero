/**
 * File: src/routes/api/v1/node/inventory/+server.ts
 * Purpose: RFC 9421 signed node inventory PUT — strictly increasing revision,
 *          devices belong to the caller's worker only, bounded payload.
 * Backlinks: src/lib/server/nodes/{auth,service}.ts
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireNodeSignature } from '$lib/server/nodes/auth';
import { INVENTORY_MAX_BYTES, applyInventory, parseInventory } from '$lib/server/nodes/service';

export const PUT: RequestHandler = async (event) => {
  const { node, body: raw } = await requireNodeSignature(event, { maxBodyBytes: INVENTORY_MAX_BYTES });
  let body: unknown;
  try {
    body = JSON.parse(raw || '{}');
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const input = parseInventory(body);
  const result = await applyInventory(node.workerId, input);
  return json(result);
};
