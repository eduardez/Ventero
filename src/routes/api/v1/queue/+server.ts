/**
 * File: src/routes/api/v1/queue/+server.ts
 * Purpose: Queue & scheduler state — active reservations, worker-derived queue
 *          workload, internal queue names and last reconciliation timestamp.
 *          DB-backed; never requires pg-boss to be running for dashboard reads.
 * Backlinks: src/lib/server/scheduler/queue.ts, src/lib/db/schema.ts
 * Last: 2025-12-30
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { and, desc, eq, gt, sql } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { jobs, resourceReservations, workers } from '$lib/db/schema';
import { hasCapability, resolveSession } from '$lib/server/auth';
import { QUEUE_NAMES } from '$lib/server/scheduler/queue';

export const GET: RequestHandler = async (event) => {
  const session = resolveSession(event);
  if (!session) throw error(401, 'Authentication required');
  if (!hasCapability(session.role, 'queue:read') && !hasCapability(session.role, 'jobs:read:any')) {
    throw error(403, 'Missing capability: queue:read');
  }

  const now = new Date();
  const [reservations, workerRows, queuedByQueue, lastEvent] = await Promise.all([
    db
      .select()
      .from(resourceReservations)
      .where(and(eq(resourceReservations.active, true), gt(resourceReservations.expires_at, now)))
      .orderBy(desc(resourceReservations.created_at)),
    db.select().from(workers),
    db
      .select({ queue: jobs.state, count: sql<number>`count(*)::int` })
      .from(jobs)
      .where(eq(jobs.state, 'QUEUED'))
      .groupBy(jobs.state),
    db
      .select({ occurred_at: sql<Date>`max(occurred_at)` })
      .from(sql`audit_events`),
  ]);

  const queueNames = [...new Set(workerRows.map((w) => w.queue).filter(Boolean))];
  const activeWorkerIds = new Set(reservations.map((r) => r.worker_id));
  const queues = queueNames.map((name) => {
    const members = workerRows.filter((w) => w.queue === name);
    return {
      name,
      workers: members.length,
      available_workers: members.filter((w) => w.state === 'AVAILABLE').length,
      pending_jobs: members.filter((w) => activeWorkerIds.has(String(w.id))).length,
      state: members.some((w) => w.state === 'AVAILABLE') ? 'active' : 'idle',
    };
  });

  const internalQueues = Object.values(QUEUE_NAMES).map(String);
  const pendingQueued = queuedByQueue[0]?.count ?? 0;

  return json({
    reservations: reservations.map((r) => ({
      id: `${r.job_id}-${r.worker_id}`,
      job_id: r.job_id,
      worker_id: r.worker_id,
      active: r.active,
      expires_at: r.expires_at.toISOString(),
      created_at: r.created_at.toISOString(),
      updated_at: r.updated_at.toISOString(),
    })),
    queues,
    internal_queues: internalQueues,
    queued_jobs: pendingQueued,
    last_reconciled_at: lastEvent[0]?.occurred_at
      ? new Date(lastEvent[0].occurred_at).toISOString()
      : null,
  });
};
