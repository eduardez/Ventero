/**
 * File: src/routes/api/v1/node/reconcile/+server.ts
 * Purpose: mTLS node startup reconciliation — returns the caller's current open
 *          attempt (if any) and a recovery hint. Reads only the caller's rows.
 * Backlinks: src/lib/server/nodes/{auth,service}.ts
 * Last: 2025-12-31
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireNodeCert } from '$lib/server/nodes/auth';
import { reconcileNode } from '$lib/server/nodes/service';

export const GET: RequestHandler = async (event) => {
  const node = await requireNodeCert(event);
  return json(await reconcileNode(node.workerId));
};
