/**
 * File: src/lib/server/queue.ts
 * Purpose: Back-compat entry point re-exporting the pg-boss scheduler queue
 *          (queues, schedules, enqueue/handler helpers live in scheduler/queue.ts).
 * Backlinks: src/lib/server/scheduler/queue.ts
 * Last: 2025-12-30
 */

export {
  JOB_NAMES,
  QUEUE_NAMES,
  RECURRING_SCHEDULES,
  enqueue,
  getQueue,
  queueStats,
  registerHandler,
  stopQueue,
  type QueueName,
  type QueuePayload,
} from '$lib/server/scheduler/queue';
