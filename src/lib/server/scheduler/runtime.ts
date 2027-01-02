/**
 * File: src/lib/server/scheduler/runtime.ts
 * Purpose: Registers pg-boss handlers for worker discovery, reconciliation and
 *          notifications. ClearML owns scheduling/assignment; reconciliation
 *          polls ClearML task status, observes worker/GPU evidence and runs the
 *          simulation/run loops. No local offer/claim/lease scheduling remains.
 * Backlinks: src/lib/server/scheduler/queue.ts, src/lib/server/simulation.ts,
 *            src/hooks.server.ts
 * Last: 2027-01-01
 */

import { and, eq, inArray, lte, ne, sql } from "drizzle-orm";
import { db } from "$lib/server/db";
import {
  auditEvents,
  clearmlSync,
  jobAttempts,
  jobEvents,
  jobs,
  resourceReservations,
  workers,
} from "$lib/db/schema";
import { getClearMLConfig, getClearMLClient } from "$lib/server/clearml/client";
import {
  clearmlTransitionPath,
  getTask,
  mapClearMlTaskStatus,
  type ClearMLTask,
} from "$lib/server/clearml/tasks";
import { listWorkers as listClearmlWorkers } from "$lib/server/clearml/workers";
import { syncQueueCatalog } from "$lib/server/queues/catalog";
import { syncClearmlWorkers } from "$lib/server/workers/inventory";
import { gpuEvidenceForTask } from "$lib/server/runs/gpu";
import { QUEUE_NAMES, registerHandler } from "./queue";
import { drainOutbox } from "$lib/server/outbox/exporter";
import { reconcileSimulations } from "$lib/server/simulation";
import { runLoopOnce } from "$lib/server/runs/worker";
import { transitionJob, type JobRow } from "$lib/server/jobs/service";
import type { JobState } from "$lib/schemas/domain";
import { resolveClearMlConnection } from '$lib/server/integrations/runtime';

const globalStore = globalThis as unknown as {
  __venteroSchedulerRuntimeStarted?: boolean;
  __venteroSchedulerRuntimePromise?: Promise<void>;
};

async function recordAuditRow(
  eventType: string,
  detail: Record<string, unknown>,
) {
  await db.insert(auditEvents).values({ event_type: eventType, detail });
}

/**
 * Current ClearML sync rows: only the attempt still open for an open local job.
 * Jobs owned by PR runs are reconciled by the run worker, never here. Historic
 * rows stay in clearml_sync for audit but do not drive the job state machine.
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
        ne(jobAttempts.state, "FINISHED"),
      ),
    )
    .innerJoin(jobs, sql`${clearmlSync.job_id} = ${jobs.id}::text`)
    .where(
      and(
        ne(clearmlSync.clearml_status, "terminal"),
        inArray(jobs.state, ["QUEUED", "STARTING", "RUNNING", "CANCELLING"]),
        sql`not exists (select 1 from runs r where r.job_id = ${jobs.id}::text)`,
      ),
    );
}

interface TaskObservation {
  changed: boolean;
  workerId: string | null;
}

/**
 * Observe ClearML's assignment without ever choosing or writing one. Records
 * one evidence event per task/worker/queue, including the matched local
 * worker id when the remote worker is already in local inventory.
 */
async function observeTaskAssignment(
  job: typeof jobs.$inferSelect,
  task: ClearMLTask,
  now: Date,
): Promise<TaskObservation> {
  const remoteWorker = task.worker?.trim() || null;
  const queue = task.queue ?? null;
  let changed = false;

  let workerId: string | null = null;
  if (remoteWorker) {
    const [byClearml] = await db
      .select({ id: workers.id })
      .from(workers)
      .where(eq(workers.clearml_id, remoteWorker))
      .limit(1);
    const [matched] = byClearml
      ? [byClearml]
      : await db
          .select({ id: workers.id })
          .from(workers)
          .where(eq(workers.name, remoteWorker))
          .limit(1);
    workerId = matched?.id ?? null;
  }

  if (!remoteWorker && !queue) return { changed, workerId };

  const [existing] = await db
    .select({ id: jobEvents.id })
    .from(jobEvents)
    .where(
      and(
        eq(jobEvents.job_id, job.id),
        eq(jobEvents.event_type, "job.clearml_observed"),
        sql`${jobEvents.detail}->>'task_id' = ${task.id}`,
        sql`coalesce(${jobEvents.detail}->>'worker', '') = ${remoteWorker ?? ""}`,
        sql`coalesce(${jobEvents.detail}->>'queue', '') = ${queue ?? ""}`,
      ),
    )
    .limit(1);
  if (!existing) {
    const gpu = await gpuEvidenceForTask(task);
    await db.insert(jobEvents).values({
      job_id: job.id,
      event_type: "job.clearml_observed",
      detail: {
        task_id: task.id,
        worker: remoteWorker,
        queue,
        local_worker_id: workerId,
        worker_name: gpu.worker_name,
        gpu_uuids: gpu.gpu_uuids,
        gpu_names: gpu.gpu_names,
        gpu_memory_mb: gpu.gpu_memory_mb,
        source: gpu.source,
      },
      occurred_at: now,
    });
    changed = true;
  }
  return { changed, workerId };
}

/**
 * Poll ClearML for tasks tied to open local jobs and advance local state
 * through the shared state machine. Handles fast completion in one poll
 * (QUEUED -> COMPLETED), cancellation via the CANCELLING path, and repeated
 * passes/restarts without duplicate transitions or evidence events.
 */
export async function reconcileClearMlTasks(
  now = new Date(),
): Promise<{ checked: number; updated: number; errors: number }> {
  try {
    await resolveClearMlConnection();
  } catch {
    return { checked: 0, updated: 0, errors: 0 };
  }
  const open = await listClearMlSyncCandidates();
  const seen = new Set<string>();
  let updated = 0;
  let errors = 0;

  for (const { sync, job, attempt } of open) {
    const key = `${job.id}:${sync.clearml_task_id}`;
    if (seen.has(key)) continue;
    seen.add(key);

    let task: ClearMLTask | null;
    try {
      task = await getTask(sync.clearml_task_id, getClearMLClient());
    } catch {
      errors += 1;
      continue;
    }
    if (!task) continue;

    try {
      const obs = await observeTaskAssignment(job, task, now);
      let changed = obs.changed;
      const cancelling = job.state === "CANCELLING";
      const mapped = mapClearMlTaskStatus(task.status, { cancelling });

      if (!mapped.target) {
        const patch: Partial<typeof clearmlSync.$inferInsert> = {};
        if (sync.clearml_status !== task.status) {
          patch.clearml_status = task.status;
          patch.status_updated_at = now;
        }
        if (obs.workerId && sync.worker_id !== obs.workerId)
          patch.worker_id = obs.workerId;
        if (Object.keys(patch).length) {
          await db
            .update(clearmlSync)
            .set(patch)
            .where(
              and(
                eq(clearmlSync.job_id, job.id),
                eq(clearmlSync.clearml_task_id, sync.clearml_task_id),
              ),
            );
          changed = true;
        }
        if (changed) updated += 1;
        continue;
      }

      const target =
        cancelling && mapped.target === "COMPLETED"
          ? "CANCELLED"
          : mapped.target;
      const terminal =
        target === "COMPLETED" || target === "FAILED" || target === "CANCELLED";
      const path = clearmlTransitionPath(job.state as JobState, target);

      if (!path) {
        if (terminal) {
          await recordAuditRow("scheduler.clearml_unmapped", {
            job_id: job.id,
            task_id: sync.clearml_task_id,
            job_state: job.state,
            clearml_status: task.status,
          });
          const rows = await db
            .update(clearmlSync)
            .set({
              clearml_status: "terminal",
              status_updated_at: now,
              ...(obs.workerId ? { worker_id: obs.workerId } : {}),
            })
            .where(
              and(
                eq(clearmlSync.job_id, job.id),
                eq(clearmlSync.clearml_task_id, sync.clearml_task_id),
              ),
            )
            .returning({ clearml_task_id: clearmlSync.clearml_task_id });
          if (rows.length || changed) updated += 1;
        } else if (changed) {
          updated += 1;
        }
        continue;
      }

      let current: JobRow = { ...job };
      for (const next of path) {
        current = await transitionJob(current, next, {
          actor: "scheduler",
          eventType: "job.clearml_sync",
          detail: {
            clearml_task_id: sync.clearml_task_id,
            clearml_status: task.status,
          },
        });
        changed = true;
      }

      if (terminal) {
        const outcome =
          target === "CANCELLED"
            ? "CANCELLED"
            : (mapped.outcome ??
              (target === "COMPLETED" ? "FINISHED" : "FAILED"));
        const rows = await db
          .update(jobAttempts)
          .set({
            state: mapped.attemptState ?? "FINISHED",
            outcome,
            ended_at: now,
            lease_expires_at: null,
          })
          .where(
            and(
              eq(jobAttempts.id, attempt.id),
              ne(jobAttempts.state, "FINISHED"),
            ),
          )
          .returning({ id: jobAttempts.id });
        if (rows.length) changed = true;
      } else if (mapped.attemptState === "RUNNING") {
        const rows = await db
          .update(jobAttempts)
          .set({ state: "RUNNING" })
          .where(
            and(
              eq(jobAttempts.id, attempt.id),
              ne(jobAttempts.state, "FINISHED"),
              ne(jobAttempts.state, "RUNNING"),
            ),
          )
          .returning({ id: jobAttempts.id });
        if (rows.length) changed = true;
      }

      const nextSyncStatus = terminal ? "terminal" : task.status;
      const patch: Partial<typeof clearmlSync.$inferInsert> = {};
      if (sync.clearml_status !== nextSyncStatus) {
        patch.clearml_status = nextSyncStatus;
        patch.status_updated_at = now;
      }
      if (obs.workerId && sync.worker_id !== obs.workerId)
        patch.worker_id = obs.workerId;
      if (Object.keys(patch).length) {
        await db
          .update(clearmlSync)
          .set(patch)
          .where(
            and(
              eq(clearmlSync.job_id, job.id),
              eq(clearmlSync.clearml_task_id, sync.clearml_task_id),
            ),
          );
        changed = true;
      }
      if (changed) updated += 1;
    } catch {
      // Hold local state; the next poll or restart retries from the DB state.
      errors += 1;
    }
  }
  return { checked: open.length, updated, errors };
}

/**
 * Release expired simulation reservations, mark silent workers OFFLINE, resume
 * simulation and poll ClearML. Historic attempt rows stay untouched: no offer
 * or lease state machine runs in Ventero anymore.
 */
export async function reconcileOnce(now = new Date()): Promise<{
  expiredReservations: number;
  offlineWorkers: number;
  simulations: number;
  clearmlChecked: number;
  clearmlUpdated: number;
}> {
  // 1. Expired reservations simply become inactive (simulation dispatch TTL).
  const expired = await db
    .update(resourceReservations)
    .set({ active: false, updated_at: now })
    .where(
      and(
        eq(resourceReservations.active, true),
        lte(resourceReservations.expires_at, now),
      ),
    )
    .returning({
      job_id: resourceReservations.job_id,
      worker_id: resourceReservations.worker_id,
    });

  // 2. Heartbeat absence 120 s marks the worker OFFLINE. Attempt history is
  //    read-only here; ClearML owns execution and assignment.
  const heartbeatCutoff = new Date(now.getTime() - 120_000);
  const silent = await db
    .select({ id: workers.id })
    .from(workers)
    .where(
      and(
        inArray(workers.state, ["AVAILABLE", "BUSY", "PAUSED", "DRAINING"]),
        lte(workers.last_heartbeat_at, heartbeatCutoff),
      ),
    );
  let offlineWorkers = 0;
  for (const w of silent) {
    await db
      .update(workers)
      .set({ state: "OFFLINE", local_state: "OFFLINE", updated_at: now })
      .where(eq(workers.id, w.id));
    offlineWorkers += 1;
  }

  const simulations = await reconcileSimulations().catch(() => 0);
  const clearMl = await reconcileClearMlTasks(now).catch(() => ({
    checked: 0,
    updated: 0,
    errors: 1,
  }));
  if (
    expired.length ||
    offlineWorkers ||
    simulations ||
    clearMl.updated ||
    clearMl.errors
  ) {
    await recordAuditRow("scheduler.reconciled", {
      expired_reservations: expired.length,
      offline_workers: offlineWorkers,
      simulations_resumed: simulations,
      clearml_checked: clearMl.checked,
      clearml_updated: clearMl.updated,
      clearml_errors: clearMl.errors,
    });
  }
  return {
    expiredReservations: expired.length,
    offlineWorkers,
    simulations,
    clearmlChecked: clearMl.checked,
    clearmlUpdated: clearMl.updated,
  };
}

async function workerDiscovery(): Promise<void> {
  // Only contacts ClearML when fully configured; never in tests/simulation.
  try {
    await resolveClearMlConnection();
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
        .filter(
          (name): name is string => typeof name === "string" && name.length > 0,
        ),
      last_activity: worker.last_activity,
      last_activity_time: worker.last_activity_time,
      last_report_time: worker.last_report_time,
      register_timeout: worker.register_timeout,
    })),
  );
  await recordAuditRow("scheduler.worker_discovery", summary);
  try {
    const catalog = await syncQueueCatalog();
    await recordAuditRow("scheduler.queue_catalog_sync", {
      seen: catalog.seen,
      added: catalog.added,
      refreshed: catalog.refreshed,
      marked_stale: catalog.marked_stale,
    });
  } catch (e) {
    await recordAuditRow("scheduler.queue_catalog_sync", {
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

export async function startSchedulerRuntime(): Promise<void> {
  if (globalStore.__venteroSchedulerRuntimeStarted) return;
  if (globalStore.__venteroSchedulerRuntimePromise)
    return globalStore.__venteroSchedulerRuntimePromise;
  if (process.env.VENTERO_DISABLE_SCHEDULER === "1") return;

  globalStore.__venteroSchedulerRuntimePromise = (async () => {
    await registerHandler(QUEUE_NAMES.worker_discovery, async () => {
      await workerDiscovery();
    });
    await registerHandler(QUEUE_NAMES.reconciliation, async () => {
      await reconcileOnce();
      await runLoopOnce().catch((e) =>
        console.warn(
          "[scheduler] run loop failed",
          e instanceof Error ? e.message : e,
        ),
      );
    });
    await registerHandler(QUEUE_NAMES.scheduling, async (batch) => {
      for (const job of batch) {
        await recordAuditRow("scheduler.scheduling_task", {
          payload: job.data,
        });
      }
    });
    await registerHandler(QUEUE_NAMES.notification, async (batch) => {
      for (const job of batch) {
        await recordAuditRow("scheduler.notification", { payload: job.data });
      }
    });
    await registerHandler(QUEUE_NAMES.outbox, async (batch) => {
      for (const job of batch) {
        const result = await drainOutbox(job.data.limit ?? 100);
        await recordAuditRow("scheduler.outbox", { result });
      }
    });
    await registerHandler(QUEUE_NAMES.runs, async (batch) => {
      for (const job of batch) {
        const result = await runLoopOnce({ limit: job.data.limit ?? 25 });
        await recordAuditRow("scheduler.runs", { result });
      }
    });
    globalStore.__venteroSchedulerRuntimeStarted = true;
  })().finally(() => {
    globalStore.__venteroSchedulerRuntimePromise = undefined;
  });
  return globalStore.__venteroSchedulerRuntimePromise;
}
