/**
 * File: src/lib/server/clearml/queues.ts
 * Purpose: ClearML queues — listing, task counts and queue metadata (READ ONLY;
 *          queue creation/deletion is never exposed here).
 * Backlinks: consumed by src/routes/api/v1/queue/**, src/lib/server/clearml/tasks.ts
 * Last: 2025-12-30
 */

import { z } from 'zod';
import { ClearMLClient, getClearMLClient, unwrap } from './client';

export const clearmlQueueSchema = z.object({
  id: z.string(),
  name: z.string(),
  tags: z.array(z.string()).optional(),
  task_count: z.number().int().nullable().optional(),
}).loose();
export type ClearMLQueue = z.infer<typeof clearmlQueueSchema>;

const queueListSchema = unwrap(z.object({ queues: z.array(clearmlQueueSchema) }).loose());

export async function listQueues(
  client: ClearMLClient = getClearMLClient()
): Promise<ClearMLQueue[]> {
  const result = await client.request(
    'queues.get_all',
    { only_fields: ['id', 'name', 'tags'], page_size: 500 },
    queueListSchema
  );
  return result.queues;
}

export async function getQueue(
  queueId: string,
  client: ClearMLClient = getClearMLClient()
): Promise<ClearMLQueue | null> {
  const queues = await listQueues(client);
  return queues.find((q) => q.id === queueId) ?? null;
}

export async function getQueueByName(
  name: string,
  client: ClearMLClient = getClearMLClient()
): Promise<ClearMLQueue | null> {
  const queues = await listQueues(client);
  return queues.find((q) => q.name === name) ?? null;
}

const countValueSchema = z.union([
  z.number().int(),
  z.object({ count: z.number().int() }).loose(),
]);

// ClearML returns `{ counts: { <queue_id>: <count> } }`; tolerate direct map too.
const queueCountResponseSchema = unwrap(
  z.union([
    z.object({ counts: z.record(z.string(), countValueSchema) }).loose(),
    z.record(z.string(), countValueSchema),
  ])
);

/** Task counts keyed by queue id. Unknown ids are omitted, not zero-filled. */
export async function getQueueTaskCounts(
  queueIds?: string[],
  client: ClearMLClient = getClearMLClient()
): Promise<Record<string, number>> {
  const result = await client.request(
    'queues.get_queue_count_ex',
    queueIds ? { queue_ids: queueIds } : {},
    queueCountResponseSchema
  );
  const raw = 'counts' in result ? result.counts : result;
  const counts: Record<string, number> = {};
  for (const [id, value] of Object.entries(raw)) {
    counts[id] = typeof value === 'number' ? value : value.count;
  }
  return counts;
}

export interface QueueStats extends ClearMLQueue {
  task_count_actual: number | null;
}

export async function listQueueStats(
  client: ClearMLClient = getClearMLClient()
): Promise<QueueStats[]> {
  const queues = await listQueues(client);
  const counts = await getQueueTaskCounts(
    queues.map((q) => q.id),
    client
  );
  return queues.map((q) => ({
    ...q,
    task_count_actual: counts[q.id] ?? q.task_count ?? null,
  }));
}
