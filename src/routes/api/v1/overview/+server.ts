/**
 * File: src/routes/api/v1/overview/+server.ts
 * Purpose: Aggregate operational snapshot — worker pool, job state counts,
 *          active reservations and pending reviews (no fabricated metrics).
 * Backlinks: src/lib/server/workers/inventory.ts, src/lib/db/schema.ts
 * Last: 2025-12-30
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { and, count, eq, gt, sql } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { jobs, resourceReservations, reviews } from '$lib/db/schema';
import { listWorkers } from '$lib/server/workers/inventory';
import { hasCapability, resolveSession } from '$lib/server/auth';

export const GET: RequestHandler = async (event) => {
  const session = resolveSession(event);
  if (!session) throw error(401, 'Authentication required');
  if (!hasCapability(session.role, 'jobs:read:any') && !hasCapability(session.role, 'jobs:read:own')) {
    throw error(403, 'Missing capability: jobs:read:any or jobs:read:own');
  }
  if (!hasCapability(session.role, 'workers:read')) {
    throw error(403, 'Missing capability: workers:read');
  }
  const canAnyJobs = hasCapability(session.role, 'jobs:read:any');
  const jobStateQuery = canAnyJobs
    ? db.select({ state: jobs.state, count: count() }).from(jobs).groupBy(jobs.state)
    : db
        .select({ state: jobs.state, count: count() })
        .from(jobs)
        .where(eq(jobs.owner_discord_user_id, session.userId))
        .groupBy(jobs.state);

  const pendingReviewQuery = canAnyJobs
    ? db.select({ count: count() }).from(reviews).where(eq(reviews.resolved, false))
    : db
        .select({ count: count() })
        .from(reviews)
        .innerJoin(jobs, sql`${jobs.id}::text = ${reviews.job_id}`)
        .where(and(eq(reviews.resolved, false), eq(jobs.owner_discord_user_id, session.userId)));

  const activeReservationQuery = canAnyJobs
    ? db
        .select({ count: count() })
        .from(resourceReservations)
        .where(
          and(
            eq(resourceReservations.active, true),
            gt(resourceReservations.expires_at, new Date()),
          ),
        )
    : db
        .select({ count: count() })
        .from(resourceReservations)
        .innerJoin(jobs, sql`${jobs.id}::text = ${resourceReservations.job_id}`)
        .where(
          and(
            eq(resourceReservations.active, true),
            gt(resourceReservations.expires_at, new Date()),
            eq(jobs.owner_discord_user_id, session.userId),
          ),
        );

  const [inventory, jobRows, activeReservations, pendingReviews] = await Promise.all([
    listWorkers(),
    jobStateQuery,
    activeReservationQuery,
    pendingReviewQuery,
  ]);

  const byState: Record<string, number> = {};
  let totalJobs = 0;
  for (const row of jobRows) {
    const n = Number(row.count);
    byState[row.state] = n;
    totalJobs += n;
  }
  const availableWorkers = inventory.filter((w) => w.state === 'AVAILABLE').length;
  const poolVramGb = inventory.reduce((sum, w) => sum + w.gpu_memory_gb, 0);
  const activeJobStates = ['RUNNING', 'STARTING', 'QUEUED', 'WAITING_FOR_RESOURCES'];
  const activeJobs = activeJobStates.reduce((sum, s) => sum + (byState[s] ?? 0), 0);
  const failedJobs = (byState.FAILED ?? 0) + (byState.TIMED_OUT ?? 0);

  const workerStats = {
    total: inventory.length,
    available: availableWorkers,
    busy: inventory.filter((w) => w.state === 'BUSY').length,
    offline: inventory.filter((w) => w.state === 'OFFLINE').length,
    quarantined: inventory.filter((w) => w.state === 'QUARANTINED').length,
    total_vram_gb: poolVramGb,
  };

  return json({
    generated_at: new Date().toISOString(),
    workers: workerStats,
    jobs: {
      total: totalJobs,
      active: activeJobs,
      failed: failedJobs,
      by_state: byState,
    },
    queue: {
      active_reservations: Number(activeReservations[0]?.count ?? 0),
      pending_reviews: Number(pendingReviews[0]?.count ?? 0),
    },
    // Flat aliases for lightweight clients.
    total_workers: workerStats.total,
    available_workers: workerStats.available,
    total_jobs: totalJobs,
    active_jobs: activeJobs,
    failed_jobs: failedJobs,
    total_vram_gb: poolVramGb,
    active_reservations: Number(activeReservations[0]?.count ?? 0),
  });
};

