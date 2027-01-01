/**
 * File: src/lib/server/runs/store.ts
 * Purpose: Transactional persistence for runs: append-only events, delivery
 *          outbox rows keyed by run+seq+destination+kind, leased claims and
 *          terminal guards. No route writes runs directly; services call these.
 * Backlinks: src/lib/server/runs/service.ts, src/lib/server/runs/delivery.ts
 * Last: 2027-01-01
 */

import { and, asc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { db, type DbTransaction } from '$lib/server/db';
import { runDeliveries, runEvents, runs } from '$lib/db/schema';
import type { DeliveryDestination, DeliveryKind, RunDeliveryRow, RunRowLike } from './types';

export const TERMINAL_EXECUTION_STATES = ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'] as const;

export function isTerminalRun(run: Pick<RunRowLike, 'terminal_at'>): boolean {
  return Boolean(run.terminal_at);
}

export interface EventInput {
  run_id: string;
  kind: string;
  detail?: Record<string, unknown>;
  destinations?: DeliveryDestination[];
  deliveryKind?: DeliveryKind;
}

/** Append an event and its delivery rows atomically; sequence is gap-free per run. */
export async function appendRunEvent(tx: DbTransaction, input: EventInput): Promise<{ seq: number }> {
  // Serialize per-run event appends so concurrent simulation/cancel/delivery
  // work cannot reuse the same sequence number.
  await tx.execute(sql`select id from runs where id = ${input.run_id} for update`);
  const [row] = await tx
    .select({ next: sql<number>`coalesce(max(${runEvents.seq}), 0)::int + 1` })
    .from(runEvents)
    .where(eq(runEvents.run_id, input.run_id));
  const seq = Number(row?.next ?? 1);
  const now = new Date();
  await tx.insert(runEvents).values({
    run_id: input.run_id,
    seq,
    kind: input.kind,
    detail: input.detail ?? {},
    created_at: now,
  });
  if (input.destinations?.length) {
    await tx
      .insert(runDeliveries)
      .values(
        input.destinations.map((destination) => ({
          run_id: input.run_id,
          seq,
          destination,
          kind: input.deliveryKind ?? 'milestone',
          status: 'pending',
          attempts: 0,
          next_attempt_at: now,
          created_at: now,
          updated_at: now,
        })),
      )
      .onConflictDoNothing();
  }
  return { seq };
}

export async function recordRunEvent(
  runId: string,
  kind: string,
  detail: Record<string, unknown> = {},
): Promise<void> {
  await db.transaction((tx) => appendRunEvent(tx, { run_id: runId, kind, detail }));
}

export async function listRunEvents(runId: string, limit = 50) {
  const rows = await db
    .select()
    .from(runEvents)
    .where(eq(runEvents.run_id, runId))
    .orderBy(asc(runEvents.seq))
    .limit(limit);
  return rows;
}

/**
 * Claim one due delivery with a 60 s lease. Serialized per run+destination:
 * a destination only claims the next pending row when no earlier row for the
 * same run+destination is still pending/claimed/retry and no lease is live.
 */
export async function claimNextDelivery(workerId: string, now = new Date()) {
  return db.transaction(async (tx) => {
    const candidates = await tx
      .select()
      .from(runDeliveries)
      .where(
        and(
          inArray(runDeliveries.status, ['pending', 'retry', 'claimed']),
          lte(runDeliveries.next_attempt_at, now),
          or(isNull(runDeliveries.lease_expires_at), lte(runDeliveries.lease_expires_at, now)),
        ),
      )
      .orderBy(asc(runDeliveries.created_at), asc(runDeliveries.seq), asc(runDeliveries.destination))
      .limit(25)
      .for('update', { skipLocked: true });
    for (const row of candidates) {
      const [earlier] = await tx
        .select({ id: runDeliveries.id })
        .from(runDeliveries)
        .where(
          and(
            eq(runDeliveries.run_id, row.run_id),
            row.destination === 'github.comment'
              ? eq(runDeliveries.destination, row.destination)
              : inArray(runDeliveries.destination, ['discord.parent', 'discord.thread']),
            or(
              sql`${runDeliveries.seq} < ${row.seq}`,
              and(eq(runDeliveries.seq, row.seq), sql`${runDeliveries.destination} < ${row.destination}`),
            ),
            inArray(runDeliveries.status, ['pending', 'retry', 'claimed']),
          ),
        )
        .limit(1);
      if (earlier) continue;
      const leaseExpires = new Date(now.getTime() + 60_000);
      const [claimed] = await tx
        .update(runDeliveries)
        .set({
          status: 'claimed',
          lease_owner: workerId,
          lease_expires_at: leaseExpires,
          attempts: row.attempts + 1,
          updated_at: now,
        })
        .where(and(eq(runDeliveries.id, row.id), eq(runDeliveries.attempts, row.attempts)))
        .returning();
      if (claimed) return claimed;
    }
    return null;
  });
}

// Reclaim after a crash, but fence late results from the previous owner.
function currentClaim(row: RunDeliveryRow) {
  return and(eq(runDeliveries.id, row.id), eq(runDeliveries.status, 'claimed'), eq(runDeliveries.attempts, row.attempts));
}

export async function markDeliverySent(row: RunDeliveryRow, remoteId?: string | null): Promise<void> {
  const now = new Date();
  await db
    .update(runDeliveries)
    .set({
      status: 'sent',
      remote_id: remoteId ?? null,
      lease_owner: null,
      lease_expires_at: null,
      sent_at: now,
      updated_at: now,
    })
    .where(currentClaim(row));
}

export async function markDeliveryRetry(row: RunDeliveryRow, error: string, nextAttemptAt: Date): Promise<void> {
  await db
    .update(runDeliveries)
    .set({
      status: 'retry',
      last_error: error.slice(0, 300),
      next_attempt_at: nextAttemptAt,
      lease_owner: null,
      lease_expires_at: null,
      updated_at: new Date(),
    })
    .where(currentClaim(row));
}

export async function markDeliveryFailed(row: RunDeliveryRow, error: string): Promise<void> {
  await db
    .update(runDeliveries)
    .set({
      status: 'failed',
      last_error: error.slice(0, 300),
      lease_owner: null,
      lease_expires_at: null,
      updated_at: new Date(),
    })
    .where(currentClaim(row));
}

/** Return a failed delivery to the queue for an operator replay. */
export async function requeueDelivery(id: string): Promise<boolean> {
  const now = new Date();
  const rows = await db
    .update(runDeliveries)
    .set({
      status: 'pending',
      next_attempt_at: now,
      lease_owner: null,
      lease_expires_at: null,
      last_error: null,
      updated_at: now,
    })
    .where(eq(runDeliveries.id, id))
    .returning({ id: runDeliveries.id });
  return rows.length > 0;
}

export async function acquireRunReconcileLease(runId: string, owner: string, now = new Date()): Promise<boolean> {
  const rows = await db
    .update(runs)
    .set({ reconcile_owner: owner, reconcile_lease_until: new Date(now.getTime() + 60_000) })
    .where(
      and(
        eq(runs.id, runId),
        or(isNull(runs.reconcile_lease_until), lte(runs.reconcile_lease_until, now)),
      ),
    )
    .returning({ id: runs.id });
  return rows.length > 0;
}
