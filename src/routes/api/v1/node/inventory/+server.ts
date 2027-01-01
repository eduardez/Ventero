/**
 * File: src/routes/api/v1/node/inventory/+server.ts
 * Purpose: mTLS node inventory PUT — strictly increasing revision, devices
 *          belong to the caller's worker only, bounded payload.
 * Backlinks: src/lib/server/nodes/{auth,service}.ts
 * Last: 2025-12-31
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireNodeCert } from '$lib/server/nodes/auth';
import { INVENTORY_MAX_BYTES, applyInventory, parseInventory } from '$lib/server/nodes/service';

export const PUT: RequestHandler = async (event) => {
  const node = await requireNodeCert(event);
  const raw = await event.request.text();
  if (raw.length > INVENTORY_MAX_BYTES) throw error(413, 'inventory payload too large');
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
