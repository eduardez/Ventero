/**
 * File: src/routes/api/v1/reviews/+server.ts
 * Purpose: Review queue — pending and resolved approval rows joined with job
 *          display metadata. GET only; decisions happen via job state routes.
 * Backlinks: src/lib/db/schema.ts (reviews), src/routes/api/v1/jobs/**
 * Last: 2025-12-30
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { desc, sql } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { jobs, reviews } from '$lib/db/schema';
import { requireCap } from '$lib/server/jobs/service';

export const GET: RequestHandler = async (event) => {
  requireCap(event, 'jobs:approve');
  const includeResolved = event.url.searchParams.get('all') === '1';

  const rows = await db
    .select({
      job_id: reviews.job_id,
      job_attempt_id: reviews.job_attempt_id,
      decision: reviews.decision,
      decision_detail: reviews.decision_detail,
      decided_by: reviews.decided_by,
      occurred_at: reviews.occurred_at,
      resolved_at: reviews.resolved_at,
      resolved: reviews.resolved,
      display_id: jobs.display_id,
      state: jobs.state,
      owner: jobs.owner_discord_user_id,
      repo: jobs.repo,
    })
    .from(reviews)
    .leftJoin(jobs, sql`${jobs.id}::text = ${reviews.job_id}`)
    .orderBy(desc(reviews.occurred_at))
    .limit(200);

  const mapped = rows
    .filter((r) => includeResolved || !r.resolved)
    .map((r) => ({
      job_id: r.job_id,
      job_attempt_id: r.job_attempt_id,
      decision: r.decision,
      decision_detail: r.decision_detail,
      decided_by: r.decided_by,
      occurred_at: r.occurred_at.toISOString(),
      resolved_at: r.resolved_at ? r.resolved_at.toISOString() : null,
      resolved: r.resolved,
      display_id: r.display_id,
      state: r.state,
      owner_discord_user_id: r.owner,
      repo: r.repo,
    }));

  return json({ reviews: mapped, pending: mapped.filter((r) => !r.resolved).length });
};
