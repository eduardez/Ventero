/**
 * File: src/lib/server/clearml/events.ts
 * Purpose: ClearML task event feed — task log chunks and status/event records used
 *          for the dashboard timeline and live log polling.
 * Backlinks: consumed by src/routes/api/v1/jobs/[id]/logs, src/routes/api/v1/jobs/[id]/timeline
 * Last: 2025-12-30
 */

import { z } from 'zod';
import { ClearMLClient, getClearMLClient, unwrap } from './client';

export const taskEventSchema = z.object({
  id: z.string().optional(),
  task: z.string().optional(),
  type: z.string().optional(),
  level: z.string().optional(),
  message: z.string().optional(),
  timestamp: z.union([z.string(), z.number()]).optional(),
  worker: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
}).loose();
export type TaskEvent = z.infer<typeof taskEventSchema>;

const taskEventsSchema = unwrap(
  z.union([
    z.object({ events: z.array(taskEventSchema) }).loose(),
    z.array(taskEventSchema),
  ])
);

export interface GetTaskEventsParams {
  /** Only events at or after this timestamp (ISO 8601). */
  from?: string;
  /** Only events up to this timestamp (ISO 8601). */
  to?: string;
  /** Maximum events to return. */
  limit?: number;
}

/** Fetch ClearML task events (`events.get_task_events`). */
export async function getTaskEvents(
  taskId: string,
  params: GetTaskEventsParams = {},
  client: ClearMLClient = getClearMLClient()
): Promise<TaskEvent[]> {
  const result = await client.request(
    'events.get_task_events',
    {
      task: taskId,
      ...(params.from ? { from_date: params.from } : {}),
      ...(params.to ? { to_date: params.to } : {}),
      ...(params.limit !== undefined ? { page_size: params.limit } : {}),
    },
    taskEventsSchema
  );
  return Array.isArray(result) ? result : result.events;
}

export const taskLogChunkSchema = z.object({
  timestamp: z.union([z.string(), z.number()]).optional(),
  message: z.string().optional(),
  level: z.string().optional(),
  worker: z.string().nullable().optional(),
}).loose();
export type TaskLogChunk = z.infer<typeof taskLogChunkSchema>;

const taskLogSchema = unwrap(
  z.union([
    z.object({ log: z.array(taskLogChunkSchema) }).loose(),
    z.array(taskLogChunkSchema),
    z.object({ log: z.string() }).loose(),
  ])
);

export interface GetTaskLogParams {
  /** Only log lines at or after this timestamp (ISO 8601). */
  from?: string;
  /** Maximum number of log lines. */
  lines?: number;
}

/**
 * Fetch recent task log chunks (`events.get_task_log`).
 * Normalizes string blobs into a single chunk so callers always get a list.
 */
export async function getTaskLog(
  taskId: string,
  params: GetTaskLogParams = {},
  client: ClearMLClient = getClearMLClient()
): Promise<TaskLogChunk[]> {
  const result = await client.request(
    'events.get_task_log',
    {
      task: taskId,
      ...(params.from ? { from_date: params.from } : {}),
      ...(params.lines !== undefined ? { lines: params.lines } : {}),
    },
    taskLogSchema
  );

  if (Array.isArray(result)) return result;
  if ('log' in result) {
    return typeof result.log === 'string' ? [{ message: result.log }] : result.log;
  }
  return [];
}

/** Merge log chunks into a plain-text buffer (oldest first). */
export function logChunksToText(chunks: TaskLogChunk[]): string {
  return chunks
    .map((c) => (c.message ?? '').replace(/\r\n/g, '\n'))
    .filter(Boolean)
    .join('');
}
