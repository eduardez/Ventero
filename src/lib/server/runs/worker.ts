/**
 * File: src/lib/server/runs/worker.ts
 * Purpose: Durable run loop entry points: reconcile open runs, reconcile
 *          unconfirmed ClearML dispatch intents by unique attempt marker, drain
 *          the run delivery outbox. Wired as a pg-boss recurring queue and safe
 *          to call directly in tests.
 * Backlinks: src/lib/server/scheduler/runtime.ts, src/lib/server/runs/delivery.ts,
 *            src/lib/server/runs/service.ts
 * Last: 2027-01-01
 */

import { and, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { jobs, runs, runDispatchIntents } from '$lib/db/schema';
import { drainRunDeliveries, type DeliveryDeps } from './delivery';
import { transitionJob, type JobRow } from '$lib/server/jobs/service';
import {
  finalizeRun,
  holdAmbiguousDispatch,
  reconcileAmbiguousDispatchIntents,
  reconcileRuns,
} from './service';

export interface RunLoopResult {
  reconciled: number;
  delivered: number;
  intentsHeld: number;
  intentsBound: number;
}

/**
 * One bounded pass of the run loop. Unconfirmed intents are first looked up in
 * ClearML by attempt marker; a found task is bound without re-enqueueing. Any
 * intent still unconfirmed after the timeout is held as AMBIGUOUS for an
 * operator and never blindly re-enqueued.
 */
export async function runLoopOnce(deps: DeliveryDeps & { limit?: number } = {}): Promise<RunLoopResult> {
  const reconciledResult = await reconcileRuns();
  const lookup = await reconcileAmbiguousDispatchIntents();
  const cutoff = new Date(Date.now() - 120_000);
  const stale = await db
    .select()
    .from(runDispatchIntents)
    .where(
      and(
        inArray(runDispatchIntents.state, ['CREATED', 'TASK_CREATED']),
        lt(runDispatchIntents.created_at, cutoff),
      ),
    )
    .limit(50);
  let staleHeld = 0;
  for (const intent of stale) {
    const [claimed] = await db
      .update(runDispatchIntents)
      .set({ state: 'AMBIGUOUS', error: 'dispatch response not confirmed within 120s; held for operator', updated_at: new Date() })
      .where(
        and(
          eq(runDispatchIntents.id, intent.id),
          inArray(runDispatchIntents.state, ['CREATED', 'TASK_CREATED']),
        ),
      )
      .returning({ id: runDispatchIntents.id });
    if (!claimed) continue;
    const [run] = await db.select().from(runs).where(eq(runs.id, intent.run_id)).limit(1);
    if (!run) continue;
    if (run.terminal_at) {
      await db
        .update(runDispatchIntents)
        .set({ state: 'FAILED', error: 'run already terminal', updated_at: new Date() })
        .where(and(eq(runDispatchIntents.id, intent.id), eq(runDispatchIntents.state, 'AMBIGUOUS')));
      continue;
    }
    await holdAmbiguousDispatch({
      runId: run.id,
      jobId: run.job_id,
      marker: intent.attempt_marker,
      reason: 'dispatch response not confirmed within 120s',
    });
    staleHeld += 1;
  }
  const orphaned = await repairOrphanRuns(cutoff);
  const delivered = await drainRunDeliveries(deps.limit ?? 25, deps);
  return {
    reconciled: reconciledResult.updated + orphaned,
    delivered,
    intentsHeld: lookup.held + staleHeld,
    intentsBound: lookup.bound,
  };
}

/** Finalize active runs left without a job row after the admission crash window; jobs are never fabricated. */
async function repairOrphanRuns(cutoff: Date): Promise<number> {
  const orphans = await db
    .select({ run: runs })
    .from(runs)
    .where(
      and(
        isNull(runs.terminal_at),
        lt(runs.created_at, cutoff),
        or(isNull(runs.job_id), sql`not exists (select 1 from jobs where jobs.id::text = ${runs.job_id})`),
      ),
    )
    .limit(50);
  let repaired = 0;
  for (const row of orphans) {
    const run = row.run;
    const reason = run.job_id
      ? `Orphaned run: bound job ${run.job_id} no longer exists; marked failed by recovery.`
      : 'Orphaned run: admission never bound a job; marked failed by recovery.';
    const startedAt = Date.now();
    const done = await finalizeRun(run, 'FAILED', { latest_issue: reason, stage: 'dispatch' });
    if (done.terminal_at && done.terminal_at.getTime() >= startedAt) repaired += 1;
  }
  return repaired;
}

/**
 * Release a run dispatch hold for an operator after verifying no remote task
 * exists. Idempotent: the intent is claimed once, and a release that crashed
 * after claiming still finalizes the run on retry. Terminal runs get no second
 * event and keep active_key cleared.
 */
export async function resumeAmbiguousIntent(intentId: string, operator: string): Promise<string> {
  const [intent] = await db.select().from(runDispatchIntents).where(eq(runDispatchIntents.id, intentId)).limit(1);
  if (!intent) throw new Error('dispatch intent not found');
  if (intent.state !== 'AMBIGUOUS' && intent.state !== 'FAILED') {
    throw new Error(`intent is ${intent.state}, not AMBIGUOUS`);
  }
  if (intent.state === 'AMBIGUOUS') {
    const [claimed] = await db
      .update(runDispatchIntents)
      .set({ state: 'FAILED', error: `released by ${operator}`, updated_at: new Date() })
      .where(and(eq(runDispatchIntents.id, intentId), eq(runDispatchIntents.state, 'AMBIGUOUS')))
      .returning({ id: runDispatchIntents.id });
    if (!claimed) {
      const [current] = await db.select().from(runDispatchIntents).where(eq(runDispatchIntents.id, intentId)).limit(1);
      if (!current || current.state !== 'FAILED') {
        throw new Error(`intent is ${current?.state ?? 'missing'}, not AMBIGUOUS`);
      }
    }
  }
  const reason = `Dispatch released by ${operator} after confirming no ClearML task exists.`;
  const [run] = await db.select().from(runs).where(eq(runs.id, intent.run_id)).limit(1);
  if (!run || run.terminal_at) return intent.run_id;
  if (run.job_id) {
    const [job] = await db.select().from(jobs).where(eq(jobs.id, run.job_id)).limit(1);
    if (job) {
      let current = job as JobRow;
      if (current.state === 'APPROVED') {
        current = await transitionJob(current, 'WAITING_FOR_RESOURCES', {
          actor: operator,
          eventType: 'run.dispatch_released',
          detail: { marker: intent.attempt_marker },
        });
      }
      if (current.state === 'WAITING_FOR_RESOURCES') {
        await transitionJob(current, 'BLOCKED', {
          actor: operator,
          eventType: 'run.dispatch_released',
          detail: { marker: intent.attempt_marker },
        }).catch(() => undefined);
      } else if (current.state === 'QUEUED') {
        await transitionJob(current, 'INTERRUPTED', {
          actor: operator,
          eventType: 'run.dispatch_released',
          detail: { marker: intent.attempt_marker },
        }).catch(() => undefined);
      } else if (current.state === 'STARTING' || current.state === 'RUNNING') {
        await transitionJob(current, 'FAILED', {
          actor: operator,
          eventType: 'run.dispatch_released',
          detail: { marker: intent.attempt_marker },
        }).catch(() => undefined);
      } else if (current.state === 'CANCELLING') {
        await transitionJob(current, 'FAILED', {
          actor: operator,
          eventType: 'run.dispatch_released',
          detail: { marker: intent.attempt_marker },
        }).catch(() => undefined);
      }
    }
  }
  await db
    .update(runs)
    .set({ dispatch_state: 'failed', admission_state: 'ADMITTED', updated_at: new Date() })
    .where(and(eq(runs.id, run.id), isNull(runs.terminal_at)));
  await finalizeRun(run, 'FAILED', { latest_issue: reason, stage: 'dispatch' });
  return intent.run_id;
}
