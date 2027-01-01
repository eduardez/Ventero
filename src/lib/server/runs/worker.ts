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

import { and, eq, inArray, isNull, lt } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { runs, runDispatchIntents } from '$lib/db/schema';
import { drainRunDeliveries, type DeliveryDeps } from './delivery';
import { holdAmbiguousDispatch, reconcileAmbiguousDispatchIntents, reconcileRuns } from './service';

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
  for (const intent of stale) {
    await db
      .update(runDispatchIntents)
      .set({ state: 'AMBIGUOUS', error: 'dispatch response not confirmed within 120s; held for operator', updated_at: new Date() })
      .where(eq(runDispatchIntents.id, intent.id));
    const [run] = await db.select().from(runs).where(eq(runs.id, intent.run_id)).limit(1);
    if (run && !run.terminal_at) {
      await holdAmbiguousDispatch({
        runId: run.id,
        jobId: run.job_id,
        marker: intent.attempt_marker,
        reason: 'dispatch response not confirmed within 120s',
      });
    }
  }
  const delivered = await drainRunDeliveries(deps.limit ?? 25, deps);
  return {
    reconciled: reconciledResult.updated,
    delivered,
    intentsHeld: lookup.held + stale.length,
    intentsBound: lookup.bound,
  };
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
  await db
    .update(runs)
    .set({
      dispatch_state: 'failed',
      admission_state: 'ADMITTED',
      execution_state: 'FAILED',
      reason: `Dispatch released by ${operator} after confirming no ClearML task exists.`,
      terminal_at: new Date(),
      updated_at: new Date(),
      active_key: null,
    })
    .where(and(eq(runs.id, intent.run_id), isNull(runs.terminal_at)));
  return intent.run_id;
}
