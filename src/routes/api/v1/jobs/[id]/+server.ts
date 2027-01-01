/**
 * File: src/routes/api/v1/jobs/[id]/+server.ts
 * Purpose: Job detail API — GET job + manifest + events + attempts (RBAC-gated),
 *          PATCH cancel/retry (ownership or privileged capability, state machine).
 * Backlinks: src/lib/server/jobs/service.ts, src/lib/schemas/domain.ts, src/lib/db/schema.ts
 * Last: 2025-12-30
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '$lib/server/db';
import { jobAttempts, jobEvents } from '$lib/db/schema';
import { canTransition, type JobState } from '$lib/schemas/domain';
import { releaseJobResources, scheduleSimulation } from '$lib/server/simulation';
import { simulationEnabled } from '$lib/server/execution/mode';
import { assertNotSuspended } from '$lib/server/auth';
import {
  assertDispatchable,
  dispatchJob,
  getJobOr404,
  jobView,
  preflightDispatch,
  requireAnyOrOwn,
  requireJobListRead,
  requireJobRead,
  requireJobRetry,
  transitionJob,
} from '$lib/server/jobs/service';

interface AttemptRow {
  attempt_id: string;
  attempt_number: number;
  state: string;
  worker_id: string | null;
  backend: string | null;
  external_id: string | null;
  outcome: string | null;
  started_at: Date;
  ended_at: Date | null;
  error: string | null;
}

const cancelSchema = z.object({
  action: z.enum(['cancel', 'retry']),
});

/** GET /api/v1/jobs/[id] — full detail. */
export const GET: RequestHandler = async (event) => {
  const job = await getJobOr404(event.params.id);
  requireJobRead(event, job.owner_discord_user_id);

  const [events, attempts] = await Promise.all([
    db.select().from(jobEvents).where(eq(jobEvents.job_id, job.id)).orderBy(asc(jobEvents.occurred_at)),
    db
      .select()
      .from(jobAttempts)
      .where(eq(jobAttempts.job_id, job.id))
      .orderBy(asc(jobAttempts.attempt_number)),
  ]);

  let manifest: unknown = {};
  try {
    manifest = JSON.parse(job.manifest_json);
  } catch {
    manifest = {};
  }

  return json({
    job: jobView(job),
    manifest,
    events: events.map((e) => ({
      event_type: e.event_type,
      detail: e.detail,
      occurred_at: e.occurred_at.toISOString(),
    })),
    attempts: attempts.map((a: AttemptRow) => ({
      attempt_id: a.attempt_id,
      attempt_number: a.attempt_number,
      state: a.state,
      worker_id: a.worker_id,
      backend: a.backend,
      external_id: a.external_id,
      outcome: a.outcome,
      started_at: a.started_at.toISOString(),
      ended_at: a.ended_at ? a.ended_at.toISOString() : null,
      error: a.error,
    })),
  });
};

/**
 * PATCH /api/v1/jobs/[id] — body `{ action: "cancel" }` or `{ action: "retry" }`.
 * Authorize before loading, so unauthorized callers cannot probe job existence.
 */
export const PATCH: RequestHandler = async (event) => {
  requireJobListRead(event);
  const job = await getJobOr404(event.params.id);

  let body: unknown;
  try {
    body = await event.request.json();
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const parsed = cancelSchema.safeParse(body);
  if (!parsed.success) throw error(422, 'invalid body: { action: "cancel" | "retry" }');

  if (parsed.data.action === 'cancel') {
    const session = requireAnyOrOwn(event, 'jobs:cancel:any', 'jobs:cancel:own', job.owner_discord_user_id);
    await assertNotSuspended(session.userId);
    const current = job.state as JobState;
    if (current === 'CANCELLED' || current === 'CANCELLING') {
      return json({ job: jobView(job), state: job.state });
    }
    if (['RUNNING', 'STARTING', 'QUEUED'].includes(current)) {
      // Stays CANCELLING until the executor acknowledges; resources release then.
      const pending = await transitionJob(job, 'CANCELLING', { actor: session.userId, eventType: 'job.cancel' });
      if (simulationEnabled()) scheduleSimulation(job.id);
      return json({ job: jobView(pending), state: pending.state });
    }
    const updated = await transitionJob(job, 'CANCELLED', { actor: session.userId, eventType: 'job.cancel' });
    await releaseJobResources(job.id, 'cancelled');
    return json({ job: jobView(updated), state: updated.state });
  }

  // Retry: owner may retry own job; admins hold jobs:retry:any.
  const session = requireJobRetry(event, job.owner_discord_user_id);
  await assertNotSuspended(session.userId);
  if (!['FAILED', 'TIMED_OUT', 'INTERRUPTED'].includes(job.state)) {
    throw error(409, `cannot retry job in state ${job.state}`);
  }
  assertDispatchable(job);
  const preflight = await preflightDispatch(job);
  const result = await dispatchJob(job, session.userId, preflight);
  return json({ job: jobView(result.job), state: result.job.state, dispatch: result });
};
