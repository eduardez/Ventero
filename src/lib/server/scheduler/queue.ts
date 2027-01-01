/**
 * File: src/lib/server/scheduler/queue.ts
 * Purpose: pg-boss internal job queue — queues, recurring schedules and typed
 *          enqueue/handler helpers for worker discovery, scheduling, reconciliation
 *          and notifications. Lazy start; no DB contact at import time.
 * Backlinks: src/lib/server/workers/inventory.ts, src/lib/server/scheduler/policy.ts,
 *            src/lib/server/queue.ts, src/lib/server/jobs/service.ts
 * Last: 2025-12-30
 */

import { PgBoss, type Job, type SendOptions } from 'pg-boss';
import { z } from 'zod';

export const QUEUE_NAMES = {
  worker_discovery: 'ventero.worker-discovery',
  scheduling: 'ventero.scheduling',
  reconciliation: 'ventero.reconciliation',
  notification: 'ventero.notification',
  outbox: 'ventero.outbox',
  runs: 'ventero.runs',
} as const;
export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

/** Older callers used `JOB_NAMES`; keep the alias as the stable contract. */
export const JOB_NAMES = {
  worker_discovery: QUEUE_NAMES.worker_discovery,
  job_sync: QUEUE_NAMES.reconciliation,
  reconciliation: QUEUE_NAMES.reconciliation,
  scheduling: QUEUE_NAMES.scheduling,
  notification: QUEUE_NAMES.notification,
  outbox: QUEUE_NAMES.outbox,
  runs: QUEUE_NAMES.runs,
} as const;

const payloadSchemas = {
  [QUEUE_NAMES.worker_discovery]: z.object({ reason: z.string().optional() }).default({}),
  [QUEUE_NAMES.scheduling]: z.object({ job_id: z.string().optional() }).default({}),
  [QUEUE_NAMES.reconciliation]: z.object({ force: z.boolean().optional() }).default({}),
  [QUEUE_NAMES.notification]: z.object({
    kind: z.string(),
    message: z.string(),
    job_id: z.string().nullable().optional(),
    user_id: z.string().nullable().optional(),
  }),
  [QUEUE_NAMES.outbox]: z.object({ limit: z.number().int().min(1).max(500).optional() }).default({}),
  [QUEUE_NAMES.runs]: z.object({ limit: z.number().int().min(1).max(100).optional() }).default({}),
} satisfies Record<QueueName, z.ZodTypeAny>;

export type QueuePayload<N extends QueueName> = z.infer<(typeof payloadSchemas)[N]>;

/** Recurring schedules (cron) registered when the queue starts. */
export const RECURRING_SCHEDULES: ReadonlyArray<{
  name: QueueName;
  cron: string;
  data: Record<string, unknown>;
}> = [
  { name: QUEUE_NAMES.worker_discovery, cron: '*/5 * * * *', data: {} },
  { name: QUEUE_NAMES.reconciliation, cron: '* * * * *', data: {} },
  { name: QUEUE_NAMES.outbox, cron: '* * * * *', data: {} },
  { name: QUEUE_NAMES.runs, cron: '* * * * *', data: {} },
];

const globalStore = globalThis as unknown as {
  __venteroPgBoss?: PgBoss;
  __venteroPgBossStart?: Promise<PgBoss>;
};

function connectionString(): string {
  return (
    process.env.DATABASE_URL || 'postgresql://ventero:ventero@localhost:5432/ventero'
  );
}

async function createAndStart(): Promise<PgBoss> {
  const boss = new PgBoss({
    connectionString: connectionString(),
    schema: 'pgboss',
    application_name: 'ventero-scheduler',
    max: 5,
    schedule: true,
  });
  boss.on('error', (err: unknown) => {
    console.error('[scheduler:queue] pg-boss error', err);
  });
  await boss.start();
  for (const name of Object.values(QUEUE_NAMES) as string[]) {
    await boss.createQueue(name, { retryLimit: 2, retryBackoff: true, expireInSeconds: 300 });
  }
  for (const s of RECURRING_SCHEDULES) {
    await boss.schedule(s.name, s.cron, s.data);
  }
  globalStore.__venteroPgBoss = boss;
  return boss;
}

/** Lazily start the shared pg-boss instance (idempotent across HMR reloads). */
export async function getQueue(): Promise<PgBoss> {
  if (globalStore.__venteroPgBoss) return globalStore.__venteroPgBoss;
  if (!globalStore.__venteroPgBossStart) {
    globalStore.__venteroPgBossStart = createAndStart().finally(() => {
      globalStore.__venteroPgBossStart = undefined;
    });
  }
  return globalStore.__venteroPgBossStart;
}

/** Validate and enqueue an internal task. Returns pg-boss job id. */
export async function enqueue<N extends QueueName>(
  name: N,
  data: QueuePayload<N>,
  options: SendOptions = {},
): Promise<string | null> {
  const parsed = payloadSchemas[name].parse(data);
  const boss = await getQueue();
  return boss.send(name, parsed as object, options);
}

/** Register a batch handler for one queue; returns the pg-boss worker id. */
export async function registerHandler<N extends QueueName>(
  name: N,
  handler: (jobs: Job<QueuePayload<N>>[]) => Promise<void>,
  options: { localConcurrency?: number; pollingIntervalSeconds?: number } = {},
): Promise<string> {
  const boss = await getQueue();
  return boss.work<QueuePayload<N>>(
    name,
    {
      localConcurrency: options.localConcurrency ?? 1,
      pollingIntervalSeconds: options.pollingIntervalSeconds ?? 2,
    },
    async (jobs) => {
      for (const job of jobs) {
        payloadSchemas[name].parse(job.data);
      }
      await handler(jobs);
    },
  );
}

/** Graceful shutdown for SIGTERM / tests. Safe when never started. */
export async function stopQueue(): Promise<void> {
  const boss = globalStore.__venteroPgBoss;
  globalStore.__venteroPgBoss = undefined;
  if (boss) await boss.stop({ graceful: true, timeout: 10_000 });
}

/** Queue depth snapshot for the Queues & Scheduler dashboard. */
export async function queueStats(): Promise<
  Array<{ name: string; queued: number; active: number; failed: number }>
> {
  const boss = await getQueue();
  const perQueue = await Promise.all(
    (Object.values(QUEUE_NAMES) as string[]).map((name) => boss.getQueueStats(name)),
  );
  return perQueue.flat().map((s) => ({
    name: s.name,
    queued: s.queuedCount,
    active: s.activeCount,
    failed: s.failedCount,
  }));
}
