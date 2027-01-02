/**
 * File: src/lib/server/jobs/service.ts
 * Purpose: Shared job API helpers — views, capability/ownership checks,
 *          state-machine-guarded updates and append-only event/audit recording.
 * Backlinks: src/routes/api/v1/jobs/**, src/lib/schemas/domain.ts, src/lib/db/schema.ts
 * Last: 2025-12-30
 */

import { error, isHttpError } from '@sveltejs/kit';
import { and, eq, lte, sql } from 'drizzle-orm';
import { db, type DbTransaction } from '$lib/server/db';
import {
  auditEvents,
  clearmlSync,
  jobAttempts,
  jobEvents,
  jobs,
  resourceReservations,
  reviews,
  runDispatchIntents,
} from '$lib/db/schema';
import {
  canTransition,
  type Capability,
  type JobState,
  type TrustProfile,
} from '$lib/schemas/domain';
import { hasCapability, requireCapability, resolveSession, type Session } from '$lib/server/auth';
import { ClearMLError, getClearMLClient, getClearMLConfig, type ClearMLClient } from '$lib/server/clearml/client';
import { getQueueByName, type ClearMLQueue } from '$lib/server/clearml/queues';
import { createTask, dequeueTask, enqueueTask, stopTask, type CreateTaskParams } from '$lib/server/clearml/tasks';
import { parseManifest, type ParsedManifest } from '$lib/server/jobs/manifest';
import { selectWorkerForJob } from '$lib/server/scheduler/policy';
import type { WorkerRecord } from '$lib/server/workers/capabilities';
import { assertSimulationAllowed } from '$lib/server/simulation-policy';
import { newSimulationTaskId, scheduleSimulation } from '$lib/server/simulation';
import { resolveClearMlConnection, resolveClearMlTargets } from '$lib/server/integrations/runtime';

export type JobRow = typeof jobs.$inferSelect;

export interface JobView {
  job_id: string;
  display_id: string;
  state: JobState;
  owner: string;
  project: string;
  origin: string;
  environment: string;
  official: boolean;
  repo: string;
  commit_sha: string;
  kind: string;
  image_alias: string;
  image_digest: string;
  resources: Record<string, unknown>;
  vram_gb_required: number;
  needs_bf16: boolean;
  priority: number;
  trust_profile: string;
  attempts: number;
  manifest_hash: string;
  created_at: string;
  updated_at: string;
}

export function jobView(row: JobRow): JobView {
  return {
    job_id: row.id,
    display_id: row.display_id,
    state: row.state as JobState,
    owner: row.owner_discord_user_id,
    project: row.project,
    origin: row.origin,
    environment: row.environment,
    official: row.official,
    repo: row.repo,
    commit_sha: row.commit_sha,
    kind: row.kind,
    image_alias: row.image,
    image_digest: row.image_digest,
    resources: (row.resources ?? {}) as Record<string, unknown>,
    vram_gb_required: row.vram_gb_required,
    needs_bf16: row.needs_bf16,
    priority: row.priority,
    trust_profile: row.trust_profile,
    attempts: row.attempts,
    manifest_hash: row.manifest_hash,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

/** Fail-closed capability gate: session must hold `capability`. */
export function requireCap(event: Parameters<ReturnType<typeof requireCapability>>[0], capability: Capability): Session {
  return requireCapability(capability)(event);
}

/**
 * Allow `anyCapability` for any holder, or `ownCapability` only when the caller
 * owns the resource. Missing session -> 401; missing right -> 403.
 */
export function requireAnyOrOwn(
  event: Parameters<ReturnType<typeof requireCapability>>[0],
  anyCapability: Capability,
  ownCapability: Capability,
  ownerId: string
): Session {
  const session = resolveSession(event);
  if (!session) throw error(401, 'Authentication required');
  if (hasCapability(session.role, anyCapability)) return session;
  if (hasCapability(session.role, ownCapability) && session.userId === ownerId) return session;
  throw error(403, `Missing capability: ${anyCapability} or ownership with ${ownCapability}`);
}

/** Read gate for jobs/attempts/artifacts/logs of one job. */
export function requireJobRead(
  event: Parameters<ReturnType<typeof requireCapability>>[0],
  ownerId: string
): Session {
  return requireAnyOrOwn(event, 'jobs:read:any', 'jobs:read:own', ownerId);
}

/** Read gate for the jobs collection: any-read or own-read (list is filtered). */
export function requireJobListRead(event: Parameters<ReturnType<typeof requireCapability>>[0]): Session {
  const session = resolveSession(event);
  if (!session) throw error(401, 'Authentication required');
  if (hasCapability(session.role, 'jobs:read:any') || hasCapability(session.role, 'jobs:read:own')) {
    return session;
  }
  throw error(403, 'Missing capability: jobs:read:any or jobs:read:own');
}

export async function getJobOr404(id: string): Promise<JobRow> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw error(404, 'job not found');
  }
  const [row] = await db.select().from(jobs).where(eq(jobs.id, id)).limit(1);
  if (!row) throw error(404, 'job not found');
  return row;
}

export interface TransitionMeta {
  eventType?: string;
  actor?: string;
  detail?: Record<string, unknown>;
}

/**
 * Validate and apply a job state transition. Illegal transitions raise 409.
 * Records a job_events row and an audit_events row in the same transaction.
 */
async function transitionJobTx(
  tx: DbTransaction,
  job: JobRow,
  to: JobState,
  meta: TransitionMeta = {}
): Promise<JobRow> {
  const from = job.state as JobState;
  if (!canTransition(from, to)) {
    throw error(409, `illegal transition ${from} -> ${to}`);
  }
  const now = new Date();
  const [row] = await tx
    .update(jobs)
    .set({ state: to, updated_at: now })
    .where(and(eq(jobs.id, job.id), eq(jobs.state, from)))
    .returning();
  if (!row) throw error(409, `job state changed concurrently (expected ${from})`);
  const detail = { from_state: from, to_state: to, ...(meta.detail ?? {}) };
  await tx.insert(jobEvents).values({
    job_id: job.id,
    event_type: meta.eventType ?? 'state_change',
    detail,
    occurred_at: now,
  });
  await tx.insert(auditEvents).values({
    job_id: job.id,
    user_id: meta.actor ?? null,
    event_type: meta.eventType ?? 'job.state_change',
    detail,
    occurred_at: now,
  });
  return row;
}

export async function transitionJob(
  job: JobRow,
  to: JobState,
  meta: TransitionMeta = {}
): Promise<JobRow> {
  return db.transaction((tx) => transitionJobTx(tx, job, to, meta));
}

/** VALIDATING -> PENDING_REVIEW, creating the pending review row. */
export async function advanceValidation(job: JobRow, actor: string): Promise<JobRow> {
  if (job.state !== 'VALIDATING') return job;
  await db.insert(reviews).values({
    job_id: job.id,
    job_attempt_id: 'n/a',
    decision: 'pending',
    decision_detail: { requested_by: actor },
    decided_by: actor,
    resolved: false,
  });
  return transitionJob(job, 'PENDING_REVIEW', {
    actor,
    eventType: 'job.validated',
    detail: { manifest_hash: job.manifest_hash },
  });
}
export async function approveJob(job: JobRow, actor: string): Promise<JobRow> {
  if (job.state !== 'PENDING_REVIEW') {
    throw error(409, `cannot approve job in state ${job.state}`);
  }
  const now = new Date();
  return db.transaction(async (tx) => {
    const approved = await transitionJobTx(tx, job, 'APPROVED', {
      actor,
      eventType: 'job.approved',
    });
    await tx
      .update(reviews)
      .set({ decision: 'approved', decided_by: actor, resolved: true, resolved_at: now })
      .where(and(eq(reviews.job_id, job.id), eq(reviews.resolved, false)));
    return approved;
  });
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export interface DispatchPreflight {
  /** Present only for the explicit DEV simulation backend. */
  worker: WorkerRecord | null;
  client: ClearMLClient | null;
  queue: ClearMLQueue | null;
  simulation: boolean;
}

/**
 * Validate the manifest and resolve the target backend. Simulation selects a
 * local worker; real dispatch resolves only the trusted ClearML queue because
 * ClearML — not Ventero — schedules and assigns the worker.
 */
export async function preflightDispatch(job: JobRow, queueName?: string): Promise<DispatchPreflight> {
  let parsedManifest: ParsedManifest;
  try {
    parsedManifest = parseManifest(JSON.parse(job.manifest_json));
  } catch {
    throw error(409, 'job manifest is invalid');
  }

  let simulation = false;
  try {
    simulation = assertSimulationAllowed();
  } catch (e) {
    throw error(503, `simulation backend unavailable: ${errorMessage(e)}`);
  }

  if (simulation) {
    const selection = await selectWorkerForJob({
      job_id: job.id,
      owner_discord_id: job.owner_discord_user_id,
      needs_bf16: job.needs_bf16,
      vram_gb_required: Math.max(1, job.vram_gb_required),
      trust_profile: job.trust_profile as TrustProfile,
      dataset: parsedManifest.manifest.dataset ?? null,
      created_at: job.created_at,
    });
    if (!selection.worker) {
      const detail = selection.detail ? ` (${selection.detail})` : '';
      throw error(409, `scheduling rejected: ${selection.reason}${detail}`);
    }
    return { worker: selection.worker, client: null, queue: null, simulation: true };
  }

  let client: ClearMLClient;
  try {
    const connection = await resolveClearMlConnection();
    client = getClearMLClient(connection);
  } catch (e) {
    throw error(503, `ClearML dispatch unavailable: ${errorMessage(e)}`);
  }
  const targets = await resolveClearMlTargets();
  const trustedQueue = queueName?.trim() || targets.trustedQueue || '';
  if (!trustedQueue) {
    throw error(503, 'ClearML dispatch unavailable: no trusted queue configured (CLEARML_TRUSTED_QUEUE)');
  }
  let queue: ClearMLQueue | null;
  try {
    queue = await getQueueByName(trustedQueue, client);
  } catch (e) {
    if (isHttpError(e)) throw e;
    throw error(503, `ClearML dispatch unavailable: ${errorMessage(e)}`);
  }
  if (!queue) throw error(503, `ClearML queue not found: ${trustedQueue}`);
  return { worker: null, client, queue, simulation: false };
}

const DISPATCHABLE_STATES: ReadonlySet<string> = new Set([
  'APPROVED',
  'WAITING_FOR_RESOURCES',
  'FAILED',
  'TIMED_OUT',
  'INTERRUPTED',
]);

/** Reject non-dispatchable states and exhausted attempt budgets before side effects. */
export function assertDispatchable(job: JobRow): void {
  if (!DISPATCHABLE_STATES.has(job.state)) {
    throw error(409, `cannot dispatch job in state ${job.state}`);
  }
  if (job.attempts >= job.max_attempts) throw error(409, 'max attempts reached');
  if (job.state === 'CANCELLING') throw error(409, 'cannot dispatch job while cancelling');
}

async function releaseReservation(jobId: string, workerId: string): Promise<void> {
  await db
    .update(resourceReservations)
    .set({ active: false, updated_at: new Date() })
    .where(
      and(
        eq(resourceReservations.job_id, jobId),
        eq(resourceReservations.worker_id, workerId),
        eq(resourceReservations.active, true)
      )
    );
}

export interface DispatchOptions {
  /** Additional/overriding ClearML task creation params (controlled artifact, marker). */
  createTask?: Partial<CreateTaskParams>;
  /** Persist a run dispatch intent before any remote call for crash reconciliation. */
  intent?: { runId: string; attemptMarker: string };
}

/**
 * Simulation reserves a local worker. Real dispatch creates and enqueues a
 * ClearML task on the trusted queue; ClearML owns scheduling and assignment.
 */
export async function dispatchJob(
  job: JobRow,
  actor: string,
  preflight: DispatchPreflight,
  options: DispatchOptions = {}
) {
  assertDispatchable(job);

  const now = new Date();
  const simulation = preflight.simulation;
  const simulationWorker = simulation ? preflight.worker : null;
  if (simulation && !simulationWorker) {
    throw error(409, 'simulation dispatch requires a selected worker');
  }
  if (simulation) {
    // Expired reservations stay active=true and would block the partial unique index.
    await db
      .update(resourceReservations)
      .set({ active: false, updated_at: now })
      .where(
        and(
          eq(resourceReservations.worker_id, simulationWorker!.worker_id),
          eq(resourceReservations.active, true),
          lte(resourceReservations.expires_at, now)
        )
      );
    // ponytail: fixed 120s reservation TTL; move to config when heartbeats exist.
    const expiresAt = new Date(now.getTime() + 120_000);
    const [claimed] = await db
      .insert(resourceReservations)
      .values({
        job_id: job.id,
        worker_id: simulationWorker!.worker_id,
        active: true,
        expires_at: expiresAt,
        created_at: now,
        updated_at: now,
      })
      .onConflictDoNothing()
      .returning({ worker_id: resourceReservations.worker_id });
    if (!claimed) {
      await recordJobEvent(
        job.id,
        'scheduling.rejected',
        { reason: 'reservation-conflict', worker_id: simulationWorker!.worker_id },
        actor
      );
      throw error(409, 'scheduling rejected: reservation-conflict');
    }
  }

  let taskId: string | null = null;
  let enqueued = false;
  let intentId: string | null = null;
  if (simulation) {
    taskId = newSimulationTaskId();
    enqueued = true;
  } else {
    const client = preflight.client;
    const queue = preflight.queue;
    if (!client || !queue) throw error(503, 'ClearML dispatch unavailable: incomplete preflight');

    if (options.intent) {
      // Deduplicate before any remote mutation. Only a definitively FAILED intent
      // may be reused; every other state might already map to a ClearML task.
      const [existing] = await db
        .select()
        .from(runDispatchIntents)
        .where(eq(runDispatchIntents.attempt_marker, options.intent.attemptMarker))
        .limit(1);
      if (existing) {
        if (existing.state !== 'FAILED') {
          throw error(409, `dispatch intent already exists in state ${existing.state}; no blind retry`);
        }
        const [reopened] = await db
          .update(runDispatchIntents)
          .set({ state: 'CREATED', clearml_task_id: null, error: null, updated_at: now })
          .where(and(eq(runDispatchIntents.id, existing.id), eq(runDispatchIntents.state, 'FAILED')))
          .returning({ id: runDispatchIntents.id });
        if (!reopened) throw error(409, 'dispatch intent changed concurrently; no blind retry');
        intentId = reopened.id;
      } else {
        const [intent] = await db
          .insert(runDispatchIntents)
          .values({
            run_id: options.intent.runId,
            attempt_marker: options.intent.attemptMarker,
            state: 'CREATED',
            created_at: now,
            updated_at: now,
          })
          .onConflictDoNothing()
          .returning({ id: runDispatchIntents.id });
        if (!intent) throw error(409, 'dispatch intent already exists; no blind retry');
        intentId = intent.id;
      }
    }

    let parsedManifest: ParsedManifest;
    try {
      parsedManifest = parseManifest(JSON.parse(job.manifest_json));
    } catch {
      throw error(409, 'job manifest is invalid');
    }
    const pinnedImage = job.image.includes('@') ? job.image : `${job.image}@${job.image_digest}`;
    const container = { ...(options.createTask?.container ?? {}), image: pinnedImage };
    // The entrypoint string is the reviewed manifest entrypoint verbatim; any
    // output-directory convention belongs to the reviewed image, not dispatch.
    const script = {
      ...(options.createTask?.script ?? {}),
      entry_point: parsedManifest.manifest.entrypoint,
    };
    const tags = [...new Set([job.id, ...(options.createTask?.tags ?? [])])];

    try {
      const task = await createTask(
        {
          name: job.display_id,
          project: (await resolveClearMlTargets()).project,
          comment: `Ventero job ${job.display_id}`,
          ...(options.createTask ?? {}),
          tags,
          container,
          script,
        },
        client
      );
      taskId = task.id;
      if (intentId) {
        await db
          .update(runDispatchIntents)
          .set({ clearml_task_id: task.id, state: 'TASK_CREATED', updated_at: new Date() })
          .where(eq(runDispatchIntents.id, intentId));
      }
      await enqueueTask(task.id, queue.id, client);
      enqueued = true;
      if (intentId) {
        await db
          .update(runDispatchIntents)
          .set({ state: 'ENQUEUED', updated_at: new Date() })
          .where(eq(runDispatchIntents.id, intentId));
      }
    } catch (e) {
      // Only a definite ClearML 4xx rejection is FAILED. Transport errors, 5xx,
      // malformed/lost responses and post-create failures are AMBIGUOUS.
      if (!taskId && e instanceof ClearMLError && e.taskId) taskId = e.taskId;
      const definiteRejection =
        !taskId && e instanceof ClearMLError && e.status !== null && e.status >= 400 && e.status < 500;
      const ambiguous = !definiteRejection;
      if (taskId && !enqueued) {
        // Best-effort remote cleanup; never mask the original ClearML failure.
        try { await stopTask(taskId, client); } catch { /* ignore */ }
      }
      if (intentId) {
        await db
          .update(runDispatchIntents)
          .set({
            state: ambiguous ? 'AMBIGUOUS' : 'FAILED',
            clearml_task_id: taskId,
            error: errorMessage(e).slice(0, 300),
            updated_at: new Date(),
          })
          .where(eq(runDispatchIntents.id, intentId))
          .catch(() => undefined);
      }
      const message = errorMessage(e);
      await recordJobEvent(job.id, 'dispatch.failed', { backend: 'clearml', error: message }, actor);
      if (isHttpError(e)) throw e;
      throw error(503, `ClearML dispatch unavailable: ${message}`);
    }
  }

  const backend = simulation ? 'simulation' : 'clearml';
  const workerId = simulation ? simulationWorker!.worker_id : null;
  const queueName = simulation ? simulationWorker!.queue : preflight.queue!.name;
  try {
    const queued = await db.transaction(async (tx) => {
      const at = new Date();
      await tx.insert(jobAttempts).values({
        job_id: job.id,
        attempt_id: `att-${taskId}`,
        attempt_number: job.attempts + 1,
        state: 'QUEUED',
        backend,
        external_id: taskId,
        started_at: at,
        worker_id: workerId,
      });
      const [bumped] = await tx
        .update(jobs)
        .set({
          assigned_worker_id: workerId,
          attempts: job.attempts + 1,
          updated_at: at,
        })
        .where(and(eq(jobs.id, job.id), eq(jobs.attempts, job.attempts)))
        .returning({ id: jobs.id });
      if (!bumped) throw error(409, `job changed concurrently (expected ${job.state})`);
      if (!simulation) {
        await tx.insert(clearmlSync).values({
          clearml_task_id: taskId!,
          job_id: job.id,
          clearml_status: 'queued',
          job_attempt_id: `att-${taskId}`,
          worker_id: null,
        });
      }
      let row = job;
      if (job.state === 'APPROVED') {
        row = await transitionJobTx(tx, row, 'WAITING_FOR_RESOURCES', {
          actor,
          eventType: 'job.waiting_for_resources',
        });
      }
      return transitionJobTx(tx, row, 'QUEUED', {
        actor,
        eventType: 'job.queued',
        detail: {
          backend,
          external_id: taskId,
          queue: queueName,
          worker_id: workerId,
        },
      });
    });
    if (simulation) scheduleSimulation(queued.id);
    const fresh = await getJobOr404(queued.id);
    return {
      job: fresh,
      queued_at: new Date().toISOString(),
      external_id: taskId,
      worker_id: workerId,
      queue: queueName,
      backend,
    };
  } catch (e) {
    if (simulation && simulationWorker) {
      await releaseReservation(job.id, simulationWorker.worker_id);
    }
    if (!simulation && taskId && enqueued) {
      // DB failure after enqueue: compensate remote task best-effort.
      try { await dequeueTask(taskId, preflight.client!); } catch { /* ignore */ }
      try { await stopTask(taskId, preflight.client!); } catch { /* ignore */ }
    }
    throw e;
  }
}

export async function recordJobEvent(
  jobId: string,
  eventType: string,
  detail: Record<string, unknown>,
  actor?: string
): Promise<void> {
  await db.insert(jobEvents).values({ job_id: jobId, event_type: eventType, detail });
  await db.insert(auditEvents).values({
    job_id: jobId,
    user_id: actor ?? null,
    event_type: eventType,
    detail,
  });
}

/** Next CL-000001 display id from the highest existing suffix (no delete reuse). */
export async function nextDisplayId(): Promise<string> {
  const [row] = await db
    .select({
      value: sql<number>`coalesce(max((substring(${jobs.display_id} from '^CL-([0-9]+)$'))::int), 0)`,
    })
    .from(jobs);
  return `CL-${String(Number(row?.value ?? 0) + 1).padStart(6, '0')}`;
}

/** Retry gate: web/API retry is admin-only (`jobs:retry:any`). */
export function requireJobRetry(
  event: Parameters<ReturnType<typeof requireCapability>>[0],
  _ownerId: string
): Session {
  return requireCapability('jobs:retry:any')(event);
}
