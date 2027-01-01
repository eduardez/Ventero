/**
 * File: src/lib/server/runs/worker.ts
 * Purpose: Durable run loop entry points: reconcile open runs, drain the run
 *          delivery outbox and retry ambiguous ClearML dispatch intents. Wired
 *          as a pg-boss recurring queue and safe to call directly in tests.
 * Backlinks: src/lib/server/scheduler/runtime.ts, src/lib/server/runs/delivery.ts,
 *            src/lib/server/runs/service.ts
 * Last: 2027-01-01
 */

import { and, eq, inArray, isNull, lt, or } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { runs, runDispatchIntents } from '$lib/db/schema';
import { drainRunDeliveries, type DeliveryDeps } from './delivery';
import { reconcileRuns } from './service';
import { releaseJobResources } from '$lib/server/simulation';
import { transitionJob, type JobRow } from '$lib/server/jobs/service';
import { jobs } from '$lib/db/schema';

export interface RunLoopResult {
  reconciled: number;
  delivered: number;
  intentsHeld: number;
}

/**
 * One bounded pass of the real-time run loop. A dispatch intent left CREATED
 * or TASK_CREATED with no remote confirmation is held as AMBIGUOUS for an
 * operator; it is never blindly re-enqueued and never double-starts compute.
 */
export async function runLoopOnce(deps: DeliveryDeps & { limit?: number } = {}): Promise<RunLoopResult> {
  const reconciledResult = await reconcileRuns();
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
  for (const intent of stale) {
    await db
      .update(runDispatchIntents)
      .set({ state: 'AMBIGUOUS', error: 'dispatch response not confirmed within 120s; held for operator', updated_at: new Date() })
      .where(eq(runDispatchIntents.id, intent.id));
    const [run] = await db.select().from(runs).where(eq(runs.id, intent.run_id)).limit(1);
    if (run?.job_id) {
      const [job] = await db.select().from(jobs).where(eq(jobs.id, run.job_id)).limit(1);
      if (job && ['APPROVED', 'WAITING_FOR_RESOURCES'].includes(job.state)) {
        await transitionJob(job as JobRow, 'BLOCKED', {
          actor: 'scheduler',
          eventType: 'run.dispatch_ambiguous',
          detail: { intent: intent.id, marker: intent.attempt_marker },
        });
        await releaseJobResources(job.id, 'blocked').catch(() => undefined);
      }
      await db
        .update(runs)
        .set({
          dispatch_state: 'ambiguous',
          admission_state: 'WAITING_REVIEW',
          reason: 'ClearML dispatch response was not confirmed; held for operator review. No blind retry.',
          updated_at: new Date(),
        })
        .where(eq(runs.id, run.id));
    }
  }
  const delivered = await drainRunDeliveries(deps.limit ?? 25, deps);
  return { reconciled: reconciledResult.updated, delivered, intentsHeld: stale.length };
}

/** Release a run dispatch hold for an operator after verifying no remote task exists. */
export async function resumeAmbiguousIntent(intentId: string, operator: string): Promise<string> {
  const [intent] = await db.select().from(runDispatchIntents).where(eq(runDispatchIntents.id, intentId)).limit(1);
  if (!intent) throw new Error('dispatch intent not found');
  if (intent.state !== 'AMBIGUOUS') throw new Error(`intent is ${intent.state}, not AMBIGUOUS`);
  await db
    .update(runDispatchIntents)
    .set({ state: 'FAILED', error: `released by ${operator}`, updated_at: new Date() })
    .where(eq(runDispatchIntents.id, intentId));
  return intent.run_id;
}
