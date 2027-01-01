/**
 * File: src/routes/api/v1/jobs/[id]/[action]/+server.ts
 * Purpose: Job lifecycle actions used by the dashboard: validate, cancel,
 *          retry, approve, reject, clone, dispatch. State machine + RBAC guarded;
 *          approve/retry/dispatch enqueue the job on ClearML.
 * Backlinks: src/lib/server/jobs/service.ts, src/lib/server/clearml/tasks.ts
 * Last: 2025-12-30
 */

import { error, json } from '@sveltejs/kit';
import { canTransition } from '$lib/schemas/domain';
import { releaseJobResources, scheduleSimulation } from '$lib/server/simulation';
import { simulationEnabled } from '$lib/server/execution/mode';
import type { RequestHandler } from './$types';
import { and, eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { jobs, resourceReservations, reviews } from '$lib/db/schema';
import type { JobState } from '$lib/schemas/domain';
import { assertNotSuspended } from '$lib/server/auth';
import {
  approveJob,
  assertDispatchable,
  advanceValidation,
  dispatchJob,
  getJobOr404,
  jobView,
  nextDisplayId,
  preflightDispatch,
  recordJobEvent,
  requireAnyOrOwn,
  requireCap,
  requireJobRetry,
  transitionJob,
  type JobRow,
} from '$lib/server/jobs/service';

const ACTIONS = ['validate', 'cancel', 'retry', 'approve', 'reject', 'clone', 'dispatch'] as const;
type Action = (typeof ACTIONS)[number];

async function cancelJob(job: JobRow, actor: string) {
  const current = job.state as JobState;
  // Idempotent cancellation: a terminal or already-pending cancel is returned as-is.
  if (current === 'CANCELLED' || current === 'CANCELLING') return job;
  if (['RUNNING', 'STARTING', 'QUEUED'].includes(current)) {
    // Running work stays CANCELLING until the executor acknowledges; resources
    // are released only by the acknowledgement path (simulation loop / worker).
    const pending = await transitionJob(job, 'CANCELLING', { actor, eventType: 'job.cancel' });
    if (simulationEnabled()) scheduleSimulation(job.id);
    return pending;
  }
  const cancelled = await transitionJob(job, 'CANCELLED', { actor, eventType: 'job.cancel' });
  await releaseJobResources(job.id, 'cancelled');
  return cancelled;
}

export const POST: RequestHandler = async (event) => {
  const action = event.params.action as Action;
  if (!(ACTIONS as readonly string[]).includes(action)) {
    throw error(404, `unknown job action: ${event.params.action}`);
  }

  const job = await getJobOr404(event.params.id);

  if (action === 'cancel') {
    const session = requireAnyOrOwn(
      event,
      'jobs:cancel:any',
      'jobs:cancel:own',
      job.owner_discord_user_id
    );
    await assertNotSuspended(session.userId);
    const updated = await cancelJob(job, session.userId);
    return json({ job: jobView(updated), state: updated.state });
  }

  if (action === 'retry') {
    const session = requireJobRetry(event, job.owner_discord_user_id);
    await assertNotSuspended(session.userId);
    if (!['FAILED', 'TIMED_OUT', 'INTERRUPTED'].includes(job.state)) {
      throw error(409, `cannot retry job in state ${job.state}`);
    }
    assertDispatchable(job);
    const preflight = await preflightDispatch(job);
    const result = await dispatchJob(job, session.userId, preflight);
    return json({ job: jobView(result.job), state: result.job.state, dispatch: result });
  }

  if (action === 'validate') {
    const session = requireAnyOrOwn(
      event,
      'jobs:read:any',
      'jobs:read:own',
      job.owner_discord_user_id
    );
    await assertNotSuspended(session.userId);
    if (job.state === 'VALIDATING') {
      const validated = await advanceValidation(job, session.userId);
      return json({ job: jobView(validated), state: validated.state });
    }
    if (job.state === 'PENDING_REVIEW') {
      return json({ job: jobView(job), state: job.state });
    }
    throw error(409, `cannot validate job in state ${job.state}`);
  }

  if (action === 'approve') {
    const session = requireCap(event, 'jobs:approve');
    await assertNotSuspended(session.userId);
    let current = job;
    if (current.state === 'VALIDATING') {
      // Preflight before advancing/approving so ClearML failures leave state untouched.
      const preflight = await preflightDispatch(current);
      current = await advanceValidation(current, session.userId);
      const approved = await approveJob(current, session.userId);
      const result = await dispatchJob(approved, session.userId, preflight);
      return json({ job: jobView(result.job), state: result.job.state, dispatch: result });
    }
    if (current.state !== 'PENDING_REVIEW') {
      throw error(409, `cannot approve job in state ${current.state}`);
    }
    const preflight = await preflightDispatch(current);
    const approved = await approveJob(current, session.userId);
    const result = await dispatchJob(approved, session.userId, preflight);
    return json({ job: jobView(result.job), state: result.job.state, dispatch: result });
  }

  if (action === 'reject') {
    const session = requireCap(event, 'jobs:approve');
    await assertNotSuspended(session.userId);
    if (job.state !== 'PENDING_REVIEW' && job.state !== 'VALIDATING') {
      throw error(409, `cannot reject job in state ${job.state}`);
    }
    await db
      .update(reviews)
      .set({
        decision: 'rejected',
        decided_by: session.userId,
        resolved: true,
        resolved_at: new Date(),
      })
      .where(and(eq(reviews.job_id, job.id), eq(reviews.resolved, false)));
    const rejected = await transitionJob(job, 'REJECTED', {
      actor: session.userId,
      eventType: 'job.rejected',
    });
    return json({ job: jobView(rejected), state: rejected.state });
  }

  if (action === 'dispatch') {
    const session = requireCap(event, 'jobs:approve');
    await assertNotSuspended(session.userId);
    assertDispatchable(job);
    const preflight = await preflightDispatch(job);
    const result = await dispatchJob(job, session.userId, preflight);
    return json({ job: jobView(result.job), state: result.job.state, dispatch: result });
  }

  // clone
  const session = requireCap(event, 'jobs:launch:admin');
  await assertNotSuspended(session.userId);
  const now = new Date();
  const displayId = await nextDisplayId();
  const [copy] = await db
    .insert(jobs)
    .values({
      display_id: displayId,
      repo: job.repo,
      commit_sha: job.commit_sha,
      manifest_json: job.manifest_json,
      manifest_hash: job.manifest_hash,
      kind: job.kind,
      trust_profile: job.trust_profile,
      image: job.image,
      image_digest: job.image_digest,
      owner_discord_user_id: session.userId,
      guild_id: job.guild_id,
      project: job.project,
      origin: 'ADMIN_WEB',
      environment: 'development',
      official: false,
      state: 'VALIDATING',
      state_machine: 'v1',
      priority: job.priority,
      resources: job.resources,
      vram_gb_required: job.vram_gb_required,
      needs_bf16: job.needs_bf16,
      created_at: now,
      updated_at: now,
      expires_at: new Date(now.getTime() + 10 * 60_000),
      expires_at_exceeded: false,
    })
    .returning();
  await recordJobEvent(copy.id, 'job.cloned', { source_job_id: job.id }, session.userId);
  return json({ job: jobView(copy), state: copy.state }, { status: 201 });
};
