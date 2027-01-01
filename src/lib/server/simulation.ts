/**
 * File: src/lib/server/simulation.ts
 * Purpose: Explicit development simulation backend — deterministic attempt
 *          lifecycle (QUEUED -> STARTING -> RUNNING -> COMPLETED/FAILED/TIMED_OUT)
 *          with events/logs, metric_events, artifacts, outbox and audit.
 *          Never used unless SIMULATION_MODE=true and APP_ENV != production.
 * Backlinks: src/lib/server/simulation-policy.ts, src/lib/server/jobs/service.ts,
 *            src/lib/server/scheduler/runtime.ts, src/db/schema.ts
 */

import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, ne } from 'drizzle-orm';
import { isHttpError } from '@sveltejs/kit';
import { db } from '$lib/server/db';
import {
  artifactReferences,
  auditEvents,
  jobAttempts,
  jobEvents,
  jobs,
  metricEvents,
  outbox,
  resourceReservations,
  workers,
} from '$lib/db/schema';
import { canTransitionWorker, type WorkerState } from '$lib/schemas/domain';
import { getJobOr404, transitionJob, type JobRow } from '$lib/server/jobs/service';
import {
  assertSimulationAllowed,
  simulationOutcomeForManifest,
  simulationMetricsForManifest,
  simulationStepMs,
  type SimulationOutcome,
} from './simulation-policy';

async function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

const globalStore = globalThis as unknown as { __venteroSimRunning?: Set<string> };
const running = (globalStore.__venteroSimRunning ??= new Set<string>());

function parseManifestSafe(row: JobRow): { kind?: string; params?: Record<string, unknown> } {
  try {
    const parsed = JSON.parse(row.manifest_json) as { kind?: string; params?: Record<string, unknown> };
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function logLine(jobId: string, line: string): Promise<void> {
  await db.insert(jobEvents).values({
    job_id: jobId,
    event_type: 'log',
    detail: { line },
  });
}

async function openAttempt(jobId: string) {
  const [attempt] = await db
    .select()
    .from(jobAttempts)
    .where(and(eq(jobAttempts.job_id, jobId), ne(jobAttempts.state, 'FINISHED')))
    .orderBy(desc(jobAttempts.attempt_number))
    .limit(1);
  return attempt ?? null;
}

async function setWorkerState(workerId: string | null, target: WorkerState): Promise<void> {
  if (!workerId) return;
  const [worker] = await db.select().from(workers).where(eq(workers.id, workerId)).limit(1);
  if (!worker) return;
  const current = worker.state as WorkerState;
  // Released workers only return to AVAILABLE from BUSY; operator states
  // (PAUSED/DRAINING/OFFLINE/QUARANTINED/UNCERTAIN) must win.
  if (target === 'AVAILABLE' && current !== 'BUSY' && current !== 'AVAILABLE') return;
  if (current === target || !canTransitionWorker(current, target)) return;
  await db
    .update(workers)
    .set({ state: target, updated_at: new Date() })
    .where(eq(workers.id, workerId));
}

export async function releaseJobResources(jobId: string, outcome = 'cancelled'): Promise<void> {
  const now = new Date();
  const attempts = await db
    .select()
    .from(jobAttempts)
    .where(and(eq(jobAttempts.job_id, jobId), ne(jobAttempts.state, 'FINISHED')));
  for (const attempt of attempts) {
    await db
      .update(jobAttempts)
      .set({ state: 'FINISHED', outcome, ended_at: now, lease_expires_at: null })
      .where(eq(jobAttempts.id, attempt.id));
    await setWorkerState(attempt.worker_id, 'AVAILABLE');
  }
  await db
    .update(resourceReservations)
    .set({ active: false, updated_at: now })
    .where(and(eq(resourceReservations.job_id, jobId), eq(resourceReservations.active, true)));
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function dataUri(mime: string, content: string): string {
  return `data:${mime};base64,${Buffer.from(content, 'utf8').toString('base64')}`;
}

async function writeOutputs(job: JobRow, attempt: typeof jobAttempts.$inferSelect, outcome: SimulationOutcome) {
  const manifest = parseManifestSafe(job);
  const metrics = simulationMetricsForManifest(manifest);
  const now = new Date();
  if (metrics.length) {
    await db
      .insert(metricEvents)
      .values(
        metrics.map((m, index) => ({
          attempt_id: attempt.id,
          stream: 'simulation',
          seq: index + 1,
          step: m.step,
          metric: m.metric,
          split: m.split,
          value: String(m.value),
          received_at: now,
        })),
      )
      .onConflictDoNothing();
  }
  const summary = {
    job_id: job.id,
    display_id: job.display_id,
    backend: 'simulation',
    outcome,
    kind: job.kind,
    metrics,
    finished_at: now.toISOString(),
  };
  const metricsJson = JSON.stringify(summary, null, 2);
  const report = [
    `# Simulation report — ${job.display_id}`,
    '',
    `- Outcome: ${outcome}`,
    `- Kind: ${job.kind}`,
    `- Repo: ${job.repo}@${job.commit_sha}`,
    `- Manifest hash: ${job.manifest_hash}`,
    `- Worker: ${attempt.worker_id ?? 'unknown'}`,
    '',
    'This run used the explicit development simulation backend. No ClearML task or external network was involved.',
    '',
  ].join('\n');
  await db.insert(artifactReferences).values([
    {
      job_id: job.id,
      attempt_id: attempt.attempt_id,
      kind: 'metrics',
      name: `metrics-${job.display_id}.json`,
      uri: dataUri('application/json', metricsJson),
      size_bytes: Buffer.byteLength(metricsJson),
      sha256: sha256Hex(metricsJson),
      created_at: now,
    },
    {
      job_id: job.id,
      attempt_id: attempt.attempt_id,
      kind: 'report',
      name: `report-${job.display_id}.md`,
      uri: dataUri('text/markdown', report),
      size_bytes: Buffer.byteLength(report),
      sha256: sha256Hex(report),
      created_at: now,
    },
  ]);
  await db.insert(outbox).values([
    {
      attempt_id: attempt.id,
      type: 'metrics.batch',
      payload: { job_id: job.id, attempt_id: attempt.attempt_id, count: metrics.length },
      created_at: now,
    },
    {
      attempt_id: attempt.id,
      type: 'job.completed',
      payload: { job_id: job.id, display_id: job.display_id, outcome },
      created_at: now,
    },
  ]);
}

/** Advance one open simulation job by one state step. Returns true when more steps may follow. */
async function advanceStep(job: JobRow): Promise<boolean> {
  const attempt = await openAttempt(job.id);
  if (!attempt || attempt.backend !== 'simulation') return false;
  const manifest = parseManifestSafe(job);
  const outcome = simulationOutcomeForManifest(manifest);

  if (job.state === 'QUEUED') {
    await db
      .update(jobAttempts)
      .set({ state: 'STARTING', lease_expires_at: new Date(Date.now() + 60_000) })
      .where(eq(jobAttempts.id, attempt.id));
    await transitionJob(job, 'STARTING', {
      actor: 'simulation',
      eventType: 'job.starting',
      detail: { backend: 'simulation', worker_id: attempt.worker_id },
    });
    await notifySimulationHooks(job.id, 'STARTING');
    return true;
  }

  if (job.state === 'STARTING') {
    await db
      .update(jobAttempts)
      .set({ state: 'RUNNING', lease_expires_at: new Date(Date.now() + 60_000) })
      .where(eq(jobAttempts.id, attempt.id));
    await setWorkerState(attempt.worker_id, 'BUSY');
    await transitionJob(job, 'RUNNING', {
      actor: 'simulation',
      eventType: 'job.running',
      detail: { backend: 'simulation', worker_id: attempt.worker_id },
    });
    await logLine(job.id, `simulation: attempt ${attempt.attempt_number} started on worker ${attempt.worker_id ?? 'unknown'}`);
    await notifySimulationHooks(job.id, 'RUNNING');
    return true;
  }

  if (job.state === 'RUNNING') {
    await logLine(job.id, `simulation: executing ${manifest.kind ?? 'smoke'} manifest (${job.repo}@${job.commit_sha})`);
    const metrics = simulationMetricsForManifest(manifest);
    for (const metric of metrics.slice(0, 6)) {
      await logLine(job.id, `metric ${metric.metric}${metric.split ? `/${metric.split}` : ''} step=${metric.step ?? 0} value=${metric.value}`);
    }
    await writeOutputs(job, attempt, outcome);
    const now = new Date();
    const error = outcome === 'FAILED' ? 'simulated failure (params.simulate_fail)' : outcome === 'TIMED_OUT' ? 'simulated timeout (params.simulate_timeout)' : null;
    await db
      .update(jobAttempts)
      .set({
        state: 'FINISHED',
        outcome,
        ended_at: now,
        error,
        lease_expires_at: null,
      })
      .where(eq(jobAttempts.id, attempt.id));
    await db
      .update(resourceReservations)
      .set({ active: false, updated_at: now })
      .where(and(eq(resourceReservations.job_id, job.id), eq(resourceReservations.active, true)));
    await transitionJob(job, outcome, {
      actor: 'simulation',
      eventType: outcome === 'COMPLETED' ? 'job.completed' : outcome === 'FAILED' ? 'job.failed' : 'job.timed_out',
      detail: { backend: 'simulation', outcome, attempt_id: attempt.attempt_id },
    });
    await setWorkerState(attempt.worker_id, 'AVAILABLE');
    await notifySimulationHooks(job.id, outcome);
    await db.insert(auditEvents).values({
      job_id: job.id,
      job_attempt_id: attempt.attempt_id,
      user_id: null,
      event_type: 'simulation.completed',
      detail: { outcome, worker_id: attempt.worker_id, backend: 'simulation' },
      occurred_at: now,
    });
    return false;
  }

  if (job.state === 'CANCELLING') {
    await transitionJob(job, 'CANCELLED', { actor: 'simulation', eventType: 'job.cancelled' });
    await releaseJobResources(job.id, 'cancelled');
    await notifySimulationHooks(job.id, 'CANCELLED');
    return false;
  }

  return false;
}

async function runLoop(jobId: string): Promise<void> {
  const stepMs = simulationStepMs();
  for (let i = 0; i < 16; i += 1) {
    if (!assertSimulationAllowed()) return;
    const job = await getJobOr404(jobId);
    if (['CANCELLED', 'COMPLETED', 'FAILED', 'TIMED_OUT', 'INTERRUPTED', 'REJECTED'].includes(job.state)) {
      await releaseJobResources(jobId, 'cancelled').catch(() => undefined);
      return;
    }
    if (!['QUEUED', 'STARTING', 'RUNNING', 'CANCELLING'].includes(job.state)) return;
    let more = false;
    try {
      more = await advanceStep(job);
    } catch (e) {
      if (isHttpError(e) && e.status === 409) {
        // Concurrent transition; reload and retry once on next iteration.
        more = true;
      } else if (isHttpError(e) && e.status === 404) {
        return;
      } else {
        console.error('[simulation] step failed', e);
        await db.insert(auditEvents).values({
          job_id: jobId,
          user_id: null,
          event_type: 'simulation.failed',
          detail: { error: e instanceof Error ? e.message : String(e), severity: 'ERROR' },
        }).catch(() => undefined);
        return;
      }
    }
    if (!more) return;
    if (stepMs > 0) await sleep(stepMs);
  }
}

/**
 * Registered by the runs service so every simulation terminal/cancelling step
 * updates the bound run and queues its outbound notifications. Kept as a hook
 * to avoid a static cycle between simulation.ts and runs/service.ts.
 */
type SimulationHook = (jobId: string, state: string) => Promise<void>;
const simHooks = globalThis as unknown as { __venteroSimulationHooks?: Set<SimulationHook> };
export function registerSimulationHook(hook: SimulationHook): () => void {
  const set = (simHooks.__venteroSimulationHooks ??= new Set());
  set.add(hook);
  return () => set.delete(hook);
}
async function notifySimulationHooks(jobId: string, state: string): Promise<void> {
  const set = simHooks.__venteroSimulationHooks;
  if (!set) return;
  for (const hook of [...set]) await hook(jobId, state).catch(() => undefined);
}

/** Start (or continue) the in-process simulation loop for a job. Fire-and-forget safe. */
export function scheduleSimulation(jobId: string): void {
  if (running.has(jobId)) return;
  running.add(jobId);
  runLoop(jobId)
    .catch((err) => console.error('[simulation] run failed', err))
    .finally(() => running.delete(jobId));
}

/** Reconciler hook: resume simulation loops for open simulation jobs. */
export async function reconcileSimulations(): Promise<number> {
  let enabled = false;
  try {
    enabled = assertSimulationAllowed();
  } catch {
    enabled = false;
  }
  if (!enabled) return 0;
  const rows = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(inArray(jobs.state, ['QUEUED', 'STARTING', 'RUNNING', 'CANCELLING']));
  let resumed = 0;
  for (const row of rows) {
    const attempt = await openAttempt(row.id);
    if (!attempt || attempt.backend !== 'simulation') continue;
    scheduleSimulation(row.id);
    resumed += 1;
  }
  return resumed;
}

export function newSimulationTaskId(): string {
  return `sim-${randomUUID()}`;
}
