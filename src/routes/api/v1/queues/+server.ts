/**
 * File: src/routes/api/v1/queues/+server.ts
 * Purpose: Admin ClearML queue catalog read — policy state (CONNECTED/STALE/
 *          DISABLED), bindings, metadata, reconciled worker stats, GPU dedup
 *          capacity and pending counts (null when ClearML unreachable).
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireCap } from '$lib/server/jobs/service';
import { listQueuePoliciesWithStats, queueTaskCountsByName } from '$lib/server/queues/catalog';

export const GET: RequestHandler = async (event) => {
  requireCap(event, 'queue:read');
  const queues = await listQueuePoliciesWithStats();
  const counts = await queueTaskCountsByName();
  return json({
    queues: queues.map((item) => ({
      ...item,
      pending_tasks: counts && typeof counts[item.queue_name] === 'number' ? counts[item.queue_name] : null,
    })),
  });
};
