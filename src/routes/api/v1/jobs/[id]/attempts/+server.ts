/**
 * File: src/routes/api/v1/jobs/[id]/attempts/+server.ts
 * Purpose: Attempt history for a job, ordered by attempt number (RBAC-gated).
 * Backlinks: src/lib/server/jobs/service.ts, src/lib/db/schema.ts
 * Last: 2025-12-30
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { asc, eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { jobAttempts } from '$lib/db/schema';
import { getJobOr404, requireJobRead } from '$lib/server/jobs/service';

/** GET /api/v1/jobs/[id]/attempts — attempt history. */
export const GET: RequestHandler = async (event) => {
  const job = await getJobOr404(event.params.id);
  requireJobRead(event, job.owner_discord_user_id);

  const rows = await db
    .select()
    .from(jobAttempts)
    .where(eq(jobAttempts.job_id, job.id))
    .orderBy(asc(jobAttempts.attempt_number));

  return json({
    attempts: rows.map((a) => ({
      attempt_id: a.attempt_id,
      attempt_number: a.attempt_number,
      state: a.state,
      worker_id: a.worker_id,
      backend: a.backend,
      external_id: a.external_id,
      outcome: a.outcome,
      error: a.error,
      started_at: a.started_at.toISOString(),
      ended_at: a.ended_at ? a.ended_at.toISOString() : null,
    })),
  });
};
