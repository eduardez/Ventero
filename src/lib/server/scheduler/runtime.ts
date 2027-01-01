/**
 * File: src/lib/server/scheduler/runtime.ts
 * Purpose: Registers pg-boss handlers for worker discovery, scheduling,
 *          reconciliation and notifications, and runs the reconciler
 *          (stale reservations/attempts + simulation resume). Idempotent.
 * Backlinks: src/lib/server/scheduler/queue.ts, src/lib/server/simulation.ts,
 *            src/hooks.server.ts
 */

import { and, eq, inArray, lte, ne, sql } from 'drizzle-orm';
import { db } from '$lib/server/db';
import {
  auditEvents,
  clearmlSync,
  jobAttempts,
  jobEvents,
  jobs,
  resourceReservations,
  workers,
} from '$lib/db/schema';
import { getClearMLConfig, getClearMLClient } from '$lib/server/clearml/client';
import { clearmlTransitionPath, getTask, mapClearMlTaskStatus } from '$lib/server/clearml/tasks';
import { listWorkers as listClearmlWorkers } from '$lib/server/clearml/workers';
import { syncClearmlWorkers } from '$lib/server/workers/inventory';
import { QUEUE_NAMES, registerHandler } from './queue';
import { drainOutbox } from '$lib/server/outbox/exporter';
import { reconcileSimulations } from '$lib/server/simulation';
import { runLoopOnce } from '$lib/server/runs/worker';
import { transitionJob, type JobRow } from '$lib/server/jobs/service';
import type { JobState } from '$lib/schemas/domain';

const globalStore = globalThis as unknown as {
  __venteroSchedulerRuntimeStarted?: boolean;
  __venteroSchedulerRuntimePromise?: Promise<void>;
};

async function recordAuditRow(eventType: string, detail: Record<string, unknown>) {
  await db.insert(auditEvents).values({ event_type: eventType, detail });
}

/**
 * Current ClearML sync rows: only the attempt still open for an open job.
 * Rows from older attempts stay in clearml_sync for audit but must never
 * drive the job state machine again.
 */
export async function listClearMlSyncCandidates() {
  return db
    .select({ sync: clearmlSync, job: jobs, attempt: jobAttempts })
    .from(clearmlSync)
    .innerJoin(
      jobAttempts,
      and(
        eq(jobAttempts.attempt_id, clearmlSync.job_attempt_id),
        eq(jobAttempts.job_id, clearmlSync.job_id),
        ne(jobAttempts.state, 'FINISHED')
      )
    )
    .innerJoin(jobs, sql`${clearmlSync.job_id} = ${jobs.id}::text`)
    .where(
      and(
        ne(clearmlSync.clearml_status, 'terminal'),
        inArray(jobs.state, ['QUEUED', 'STARTING', 'RUNNING', 'CANCELLING'])
      )
    );
}

/**
 * Poll ClearML for tasks tied to open local jobs and advance local state
 * through the shared state machine. Only runs when ClearML is configured;
 * remote errors leave local state untouched and are counted for audits.
 */
async function reconcileClearMlTasks(now = new Date()): Promise<{ checked: number; updated: number; errors: number }> {
  try {
    getClearMLConfig();
  } catch {
    return { checked: 0, updated: 0, errors: 0 };
  }
  const open = await listClearMlSyncCandidates();
  let updated = 0;
  let errors = 0;
  for (const { sync, job, attempt } of open) {
    let task;
    try {
      task = await getTask(sync.clearml_task_id, getClearMLClient());
    } catch {
      errors += 1;
      continue;
    }
    if (!task) continue;
    const cancelling = job.state === 'CANCELLING';
    const mapped = mapClearMlTaskStatus(task.status, { cancelling });
    if (!mapped.target) continue;
    const path = clearmlTransitionPath(job.state as JobState, mapped.target);
    if (!path) {
      await db
        .update(clearmlSync)
        .set({ clearml_status: task.status, status_updated_at: now })
        .where(and(eq(clearmlSync.job_id, job.id), eq(clearmlSync.clearml_task_id, sync.clearml_task_id)));
      continue;
    }
    let current: JobRow = {
      ...job,
      state: job.state,
    };
    for (const next of path) {
      current = await transitionJob(current, next, {
        actor: 'scheduler',
        eventType: 'job.clearml_sync',
        detail: { clearml_task_id: sync.clearml_task_id, clearml_status: task.status },
      });
    }
    const terminal = mapped.target === 'COMPLETED' || mapped.target === 'FAILED' || mapped.target === 'CANCELLED';
    if (terminal && mapped.attemptState) {
      await db
        .update(jobAttempts)
        .set({
          state: mapped.attemptState,
          outcome: mapped.outcome ?? null,
          ended_at: now,
          lease_expires_at: null,
        })
        .where(and(eq(jobAttempts.id, attempt.id), ne(jobAttempts.state, 'FINISHED')));
      await db
        .update(resourceReservations)
        .set({ active: false, updated_at: now })
        .where(and(eq(resourceReservations.job_id, job.id), eq(resourceReservations.active, true)));
      if (sync.worker_id) {
        await db
          .update(workers)
          .set({ state: 'AVAILABLE', updated_at: now })
          .where(and(eq(workers.id, sync.worker_id), eq(workers.state, 'BUSY')));
      }
    } else if (mapped.attemptState === 'RUNNING') {
      await db
        .update(jobAttempts)
        .set({ state: 'RUNNING' })
        .where(and(eq(jobAttempts.id, attempt.id), ne(jobAttempts.state, 'FINISHED')));
    }
    await db
      .update(clearmlSync)
      .set({
        clearml_status: terminal ? 'terminal' : task.status,
        status_updated_at: now,
      })
      .where(and(eq(clearmlSync.job_id, job.id), eq(clearmlSync.clearml_task_id, sync.clearml_task_id)));
    updated += 1;
  }
  return { checked: open.length, updated, errors };
}

/** Release expired reservations and expire attempts whose lease elapsed. */
export async function reconcileOnce(now = new Date()): Promise<{
  expiredReservations: number;
  interruptedAttempts: number;
  offlineWorkers: number;
  simulations: number;
  clearmlChecked: number;
  clearmlUpdated: number;
}> {
  // 1. Expired reservations simply become inactive; open attempts are handled below.
  const expired = await db
    .update(resourceReservations)
    .set({ active: false, updated_at: now })
    .where(and(eq(resourceReservations.active, true), lte(resourceReservations.expires_at, now)))
    .returning({ job_id: resourceReservations.job_id, worker_id: resourceReservations.worker_id });

  // 1b. Heartbeat absence 120 s: worker OFFLINE and an started attempt UNCERTAIN.
  const heartbeatCutoff = new Date(now.getTime() - 120_000);
  const silent = await db
    .select({ id: workers.id })
    .from(workers)
    .where(
      and(
        inArray(workers.state, ['AVAILABLE', 'BUSY', 'PAUSED', 'DRAINING']),
        lte(workers.last_heartbeat_at, heartbeatCutoff),
      ),
    );
  let offlineWorkers = 0;
  for (const w of silent) {
    await db
      .update(workers)
      .set({ state: 'OFFLINE', local_state: 'OFFLINE', updated_at: now })
      .where(eq(workers.id, w.id));
    const open = await db
      .select()
      .from(jobAttempts)
      .where(and(eq(jobAttempts.worker_id, w.id), ne(jobAttempts.state, 'FINISHED')));
    for (const attempt of open) {
      if (attempt.backend === 'simulation') continue;
      if (attempt.state === 'OFFERED') {
        await db
          .update(jobAttempts)
          .set({ state: 'EXPIRED', outcome: 'offer-expired', ended_at: now, lease_expires_at: null })
          .where(eq(jobAttempts.id, attempt.id));
        await db
          .update(resourceReservations)
          .set({ active: false, updated_at: now })
          .where(and(eq(resourceReservations.job_id, attempt.job_id), eq(resourceReservations.active, true)));
      } else if (attempt.state !== 'UNCERTAIN') {
        // Started/confirmed but no heartbeat: never free directly.
        await db.update(jobAttempts).set({ state: 'UNCERTAIN', outcome: 'uncertain' }).where(eq(jobAttempts.id, attempt.id));
      }
    }
    offlineWorkers += 1;
  }

  // 2. Attempts with an elapsed lease (non-simulation only; simulation loop owns its attempts).
  const stale = await db
    .select()
    .from(jobAttempts)
    .where(
      and(
        ne(jobAttempts.state, 'FINISHED'),
        lte(jobAttempts.lease_expires_at, now),
      ),
    );

  let interrupted = 0;
  for (const attempt of stale) {
    if (attempt.backend === 'simulation') continue;
    const [job] = await db.select().from(jobs).where(eq(jobs.id, attempt.job_id)).limit(1);
    if (!job) continue;
    // Spec §4.5: an attempt whose lease/heartbeat expired is UNCERTAIN,
    // never directly free. The offer (OFFERED) simply expires; a started
    // attempt holds the worker in UNCERTAIN until reconciliation decides.
    const wasOffered = attempt.state === 'OFFERED';
    await db
      .update(jobAttempts)
      .set(
        wasOffered
          ? { state: 'EXPIRED', outcome: 'offer-expired', ended_at: now, lease_expires_at: null }
          : { state: 'UNCERTAIN', outcome: 'uncertain', lease_expires_at: null }
      )
      .where(eq(jobAttempts.id, attempt.id));
    await db
      .update(resourceReservations)
      .set({ active: false, updated_at: now })
      .where(and(eq(resourceReservations.job_id, job.id), eq(resourceReservations.active, true)));
    if (attempt.worker_id) {
      await db
        .update(workers)
        .set({ state: wasOffered ? 'AVAILABLE' : 'UNCERTAIN', updated_at: now })
        .where(eq(workers.id, attempt.worker_id));
    }
    if (['QUEUED', 'STARTING', 'RUNNING'].includes(job.state)) {
      await db
        .update(jobs)
        .set({ state: 'INTERRUPTED', updated_at: now })
        .where(and(eq(jobs.id, job.id), eq(jobs.state, job.state)));
      const detail = { from_state: job.state, to_state: 'INTERRUPTED', reason: 'attempt-lease-expired' };
      await db.insert(jobEvents).values({ job_id: job.id, event_type: 'job.interrupted', detail, occurred_at: now });
      await db.insert(auditEvents).values({ job_id: job.id, job_attempt_id: attempt.attempt_id, event_type: 'job.interrupted', detail, occurred_at: now });
      interrupted += 1;
    }
  }

  const simulations = await reconcileSimulations().catch(() => 0);
  const clearMl = await reconcileClearMlTasks(now).catch(() => ({ checked: 0, updated: 0, errors: 1 }));
  if (expired.length || interrupted || simulations || clearMl.updated || clearMl.errors) {
    await recordAuditRow('scheduler.reconciled', {
      expired_reservations: expired.length,
      interrupted_attempts: interrupted,
      simulations_resumed: simulations,
      clearml_checked: clearMl.checked,
      clearml_updated: clearMl.updated,
      clearml_errors: clearMl.errors,
    });
  }
  return {
    expiredReservations: expired.length,
    interruptedAttempts: interrupted,
    offlineWorkers,
    simulations,
    clearmlChecked: clearMl.checked,
    clearmlUpdated: clearMl.updated,
  };
}

async function workerDiscovery(): Promise<void> {
  // Only contacts ClearML when fully configured; never in tests/simulation.
  try {
    getClearMLConfig();
  } catch {
    return;
  }
  const remote = await listClearmlWorkers({ limit: 500 });
  const summary = await syncClearmlWorkers(
    remote.map((worker) => ({
      id: worker.id,
      name: worker.name,
      status: worker.status,
      tags: worker.tags,
      queues: worker.queues
        ?.map((queue) => queue.name)
        .filter((name): name is string => typeof name === 'string' && name.length > 0),
      last_activity: worker.last_activity,
      last_activity_time: worker.last_activity_time,
      last_report_time: worker.last_report_time,
      register_timeout: worker.register_timeout,
    })),
  );
  await recordAuditRow('scheduler.worker_discovery', summary);
}

export async function startSchedulerRuntime(): Promise<void> {
  if (globalStore.__venteroSchedulerRuntimeStarted) return;
  if (globalStore.__venteroSchedulerRuntimePromise) return globalStore.__venteroSchedulerRuntimePromise;
  if (process.env.VENTERO_DISABLE_SCHEDULER === '1') return;

  globalStore.__venteroSchedulerRuntimePromise = (async () => {
    await registerHandler(QUEUE_NAMES.worker_discovery, async () => {
      await workerDiscovery();
    });
    await registerHandler(QUEUE_NAMES.reconciliation, async () => {
      await reconcileOnce();
      await runLoopOnce().catch((e) => console.warn('[scheduler] run loop failed', e instanceof Error ? e.message : e));
    });
    await registerHandler(QUEUE_NAMES.scheduling, async (batch) => {
      for (const job of batch) {
        await recordAuditRow('scheduler.scheduling_task', { payload: job.data });
      }
    });
    await registerHandler(QUEUE_NAMES.notification, async (batch) => {
      for (const job of batch) {
        await recordAuditRow('scheduler.notification', { payload: job.data });
      }
    });
    await registerHandler(QUEUE_NAMES.outbox, async (batch) => {
      for (const job of batch) {
        const result = await drainOutbox(job.data.limit ?? 100);
        await recordAuditRow('scheduler.outbox', { result });
      }
    });
    await registerHandler(QUEUE_NAMES.runs, async (batch) => {
      for (const job of batch) {
        const result = await runLoopOnce({ limit: job.data.limit ?? 25 });
        await recordAuditRow('scheduler.runs', { result });
      }
    });
    globalStore.__venteroSchedulerRuntimeStarted = true;
  })().finally(() => {
    globalStore.__venteroSchedulerRuntimePromise = undefined;
  });
  return globalStore.__venteroSchedulerRuntimePromise;
}
