/**
 * File: src/routes/api/v1/jobs/[id]/metrics/+server.ts
 * Purpose: Metric events recorded for a job's attempts (simulation or
 *          ClearML-ingested), grouped for UI display.
 * Backlinks: src/lib/db/schema.ts (metric_events), src/routes/(dashboard)/jobs/+page.svelte
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { asc, eq, inArray } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { jobAttempts, metricEvents } from '$lib/db/schema';
import { getJobOr404, requireJobRead } from '$lib/server/jobs/service';

export const GET: RequestHandler = async (event) => {
  const job = await getJobOr404(event.params.id);
  requireJobRead(event, job.owner_discord_user_id);

  const attempts = await db
    .select({ id: jobAttempts.id, attempt_id: jobAttempts.attempt_id })
    .from(jobAttempts)
    .where(eq(jobAttempts.job_id, job.id));
  if (!attempts.length) return json({ metrics: [], points: [] });

  const ids = attempts.map((a) => a.id);
  const rows = await db
    .select()
    .from(metricEvents)
    .where(inArray(metricEvents.attempt_id, ids))
    .orderBy(asc(metricEvents.received_at), asc(metricEvents.seq));

  const points = rows.map((r) => ({
    id: r.id,
    attempt_id: r.attempt_id,
    stream: r.stream,
    seq: r.seq,
    step: r.step,
    metric: r.metric,
    split: r.split,
    value: Number(r.value),
    received_at: r.received_at.toISOString(),
  }));
  return json({ metrics: points, points });
};
