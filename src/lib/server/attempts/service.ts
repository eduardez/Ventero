/**
 * File: src/lib/server/attempts/service.ts
 * Purpose: PR06 attempt lifecycle on the node API — claim an approved job into
 *          an OFFERED attempt + reservation (row lock, one open attempt per job
 *          and per worker), idempotent claim by lease/request key, then
 *          start/lease transitions with fencing by generation. All reads and
 *          writes are scoped to the calling worker derived from the mTLS cert.
 * Backlinks: src/routes/api/v1/node/claim/**, src/routes/api/v1/attempts/**
 * Last: 2025-12-31
 */

import { error, json } from '@sveltejs/kit';
import { and, eq, inArray, isNull, lte, ne, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { db, type DbTransaction } from '$lib/server/db';
import {
  auditEvents,
  jobEvents,
  jobAttempts,
  jobs,
  resourceReservations,
  workers,
} from '$lib/db/schema';
import { selectWorker } from '$lib/server/scheduler/policy';
import { listWorkers } from '$lib/server/workers/inventory';
import { parseManifest } from '$lib/server/jobs/manifest';

export const OFFER_TTL_MS = 60_000;
export const LEASE_TTL_MS = 30_000;
export const LEASE_RENEW_MS = 45_000;
export const CLAIM_RETRY_AFTER_SEC = 5;
export const START_TIMEOUT_MS = 30_000;

export interface OfferView {
  attempt_id: string;
  job_id: string;
  display_id: string;
  generation: number;
  state: string;
  image: string;
  image_digest: string;
  image_ref: string;
  trust_profile: string;
  gpu_uuid: string;
  accelerator: { uuid: string; vram_mb: number };
  vram_gb_required: number;
  command: string[];
  workdir: string;
  expiry_ms: number;
  lease_ttl_ms: number;
  expires_at: string;
}

/** Release expired reservations/offers for one worker before claiming. */
async function expireStaleOffers(tx: DbTransaction, workerId: string, now: Date): Promise<void> {
  const stale = await tx
    .select({ id: jobAttempts.id, job_id: jobAttempts.job_id, attempt_id: jobAttempts.attempt_id })
    .from(jobAttempts)
    .where(and(eq(jobAttempts.worker_id, workerId), eq(jobAttempts.state, 'OFFERED'), lte(jobAttempts.lease_expires_at, now)));
  if (stale.length === 0) return;
  await tx
    .update(jobAttempts)
    .set({ state: 'EXPIRED', ended_at: now })
    .where(inArray(jobAttempts.id, stale.map((s) => s.id)));
  await tx
    .update(resourceReservations)
    .set({ active: false, updated_at: now })
    .where(and(eq(resourceReservations.worker_id, workerId), eq(resourceReservations.active, true)));
  await tx
    .update(jobs)
    .set({ state: 'WAITING_FOR_RESOURCES', updated_at: now })
    .where(
      and(
        inArray(jobs.id, stale.map((s) => s.job_id)),
        eq(jobs.state, 'QUEUED')
      )
    );
  await tx.insert(auditEvents).values(
    stale.map((s) => ({
      job_id: s.job_id,
      event_type: 'attempt.offer_expired',
      detail: { attempt_id: s.attempt_id, worker_id: workerId },
      occurred_at: now,
    }))
  );
}

/** Build the offer/start payload for an attempt row. */
export async function offerView(attempt: typeof jobAttempts.$inferSelect): Promise<OfferView> {
  const [job] = await db.select().from(jobs).where(eq(jobs.id, attempt.job_id)).limit(1);
  if (!job) throw error(409, 'offer references a missing job');
  const manifest = parseManifest(JSON.parse(job.manifest_json)).manifest;
  const imageRef = `${job.image}@${job.image_digest}`;
  const [worker] = await db.select().from(workers).where(eq(workers.id, attempt.worker_id ?? '')).limit(1);
  const policy = (worker?.policy ?? {}) as Record<string, unknown>;
  const accelerators = Array.isArray(policy.accelerators) ? (policy.accelerators as Array<Record<string, unknown>>) : [];
  const accelerator = accelerators[0] ?? {};
  const gpuUuid = typeof accelerator.uuid === 'string' ? accelerator.uuid : '';
  const vramMb = typeof accelerator.vram_mb === 'number' ? accelerator.vram_mb : (worker?.gpu_memory_gb ?? 0) * 1024;
  const expiresMs = attempt.lease_expires_at
    ? Math.max(0, attempt.lease_expires_at.getTime() - Date.now())
    : OFFER_TTL_MS;
  return {
    attempt_id: attempt.attempt_id,
    job_id: job.id,
    display_id: job.display_id,
    generation: attempt.generation,
    state: attempt.state,
    image: job.image,
    image_digest: job.image_digest,
    image_ref: imageRef,
    trust_profile: job.trust_profile,
    gpu_uuid: gpuUuid,
    accelerator: { uuid: gpuUuid, vram_mb: vramMb },
    vram_gb_required: job.vram_gb_required,
    command: manifest.entrypoint ? [manifest.entrypoint] : [],
    workdir: `/var/lib/maritornes/attempts/${attempt.attempt_id}`,
    expiry_ms: expiresMs,
    lease_ttl_ms: LEASE_TTL_MS,
    expires_at: (attempt.lease_expires_at ?? new Date(Date.now() + OFFER_TTL_MS)).toISOString(),
  };
}

/**
 * Claim one queued job for this worker. Uses the shared scheduler policy and
 * locks candidate rows so two concurrent claims never pick the same job.
 * Returns null when nothing is claimable (caller answers 204 + Retry-After).
 */
export async function claimNextAttempt(workerId: string, requestKey?: string): Promise<OfferView | null> {
  const now = new Date();
  // Idempotent retry: same worker + request key returns the same open offer.
  if (requestKey) {
    const key = `claim:${workerId}:${requestKey}`;
    const [existing] = await db
      .select()
      .from(jobAttempts)
      .where(
        and(
          eq(jobAttempts.worker_id, workerId),
          eq(jobAttempts.state, 'OFFERED'),
          eq(jobAttempts.external_id, key)
        )
      )
      .limit(1);
    if (existing) return offerView(existing);
  }

  return db.transaction(async (tx) => {
    await expireStaleOffers(tx, workerId, now);
    const [worker] = await tx.select().from(workers).where(eq(workers.id, workerId)).for('update').limit(1);
    if (!worker) throw error(404, 'worker not found');
    if (['PAUSED', 'DRAINING', 'OFFLINE', 'QUARANTINED', 'PENDING_APPROVAL', 'PENDING_ENROLL'].includes(worker.state)) {
      return null;
    }
    const [open] = await tx
      .select()
      .from(jobAttempts)
      .where(and(eq(jobAttempts.worker_id, workerId), ne(jobAttempts.state, 'FINISHED')))
      .limit(1);
    if (open) return open.state === 'OFFERED' ? offerView(open) : null;

    const candidates = await tx
      .select()
      .from(jobs)
      .where(eq(jobs.state, 'QUEUED'))
      .orderBy(jobs.priority, jobs.created_at)
      .limit(50)
      .for('update', { skipLocked: true });
    if (candidates.length === 0) return null;

    const inventory = await listWorkers();
    const reserved = await tx
      .select({ worker_id: resourceReservations.worker_id })
      .from(resourceReservations)
      .where(and(eq(resourceReservations.active, true), sql`${resourceReservations.expires_at} > ${now}`));
    const reservedIds = new Set(reserved.map((r) => r.worker_id));
    for (const job of candidates) {
      if (reservedIds.has(workerId)) break;
      let manifest;
      try {
        manifest = parseManifest(JSON.parse(job.manifest_json)).manifest;
      } catch {
        continue;
      }
      const selection = selectWorker(
        {
          job_id: job.id,
          owner_discord_id: job.owner_discord_user_id,
          needs_bf16: job.needs_bf16,
          vram_gb_required: Math.max(1, job.vram_gb_required),
          trust_profile: job.trust_profile as never,
          dataset: manifest.dataset ?? null,
          created_at: job.created_at,
        },
        inventory,
        { reserved_worker_ids: reservedIds }
      );
      if (!selection.worker || selection.worker.worker_id !== workerId) continue;

      const attemptId = randomUUID();
      const [attempt] = await tx
        .insert(jobAttempts)
        .values({
          job_id: job.id,
          attempt_id: attemptId,
          attempt_number: job.attempts + 1,
          generation: (job.attempts ?? 0) + 1,
          state: 'OFFERED',
          worker_id: workerId,
          backend: 'maritornes',
          external_id: requestKey ? `claim:${workerId}:${requestKey}` : null,
          lease_expires_at: new Date(now.getTime() + OFFER_TTL_MS),
          started_at: now,
          created_at: now,
        })
        .returning();
      if (!attempt) continue;
      const [reservation] = await tx
        .insert(resourceReservations)
        .values({
          job_id: job.id,
          worker_id: workerId,
          active: true,
          expires_at: new Date(now.getTime() + OFFER_TTL_MS),
          created_at: now,
          updated_at: now,
        })
        .onConflictDoNothing()
        .returning({ worker_id: resourceReservations.worker_id });
      if (!reservation) {
        await tx.update(jobAttempts).set({ state: 'FINISHED', ended_at: now }).where(eq(jobAttempts.id, attempt.id));
        continue;
      }
      await tx
        .update(jobAttempts)
        .set({ resource_reservation_id: reservation.worker_id })
        .where(eq(jobAttempts.id, attempt.id));
      await tx.update(jobs).set({ state: 'STARTING', attempts: job.attempts + 1, updated_at: now }).where(eq(jobs.id, job.id));
      await tx.insert(jobEvents).values({
        job_id: job.id,
        event_type: 'attempt.offered',
        detail: { attempt_id: attemptId, worker_id: workerId, generation: attempt.generation, state_from: 'QUEUED', state_to: 'STARTING' },
        occurred_at: now,
      });
      return offerView(attempt);
    }
    return null;
  });
}

/** Look up an attempt scoped to the calling worker (never another node's rows). */
export async function attemptForWorker(workerId: string, attemptId: string) {
  const [row] = await db
    .select()
    .from(jobAttempts)
    .where(and(eq(jobAttempts.attempt_id, attemptId), eq(jobAttempts.worker_id, workerId)))
    .limit(1);
  if (!row) throw error(404, 'attempt not found for this node');
  return row;
}

export interface LeaseInput {
  generation: number;
  want_cancel?: boolean;
  want_checkpoint?: boolean;
}

/** Start an offered attempt: OFFERED -> CONFIRMED, job STARTING -> RUNNING. */
export async function startAttempt(workerId: string, attemptId: string, input: LeaseInput) {
  const now = new Date();
  return db.transaction(async (tx) => {
    const [attempt] = await tx
      .select()
      .from(jobAttempts)
      .where(and(eq(jobAttempts.attempt_id, attemptId), eq(jobAttempts.worker_id, workerId)))
      .for('update')
      .limit(1);
    if (!attempt) throw error(404, 'attempt not found for this node');
    if (attempt.generation !== input.generation) throw error(409, 'attempt generation mismatch');
    if (attempt.state === 'RUNNING') {
      return {
        attempt_id: attempt.attempt_id,
        generation: attempt.generation,
        state: attempt.state,
        lease_expires_at: (attempt.lease_expires_at ?? now).toISOString(),
        idempotent: true,
      };
    }
    if (attempt.state !== 'OFFERED') throw error(409, `cannot start attempt in state ${attempt.state}`);
    if (attempt.lease_expires_at && attempt.lease_expires_at.getTime() <= now.getTime()) {
      throw error(409, 'offer expired');
    }
    const leaseExpires = new Date(now.getTime() + LEASE_RENEW_MS);
    await tx
      .update(jobAttempts)
      .set({ state: 'CONFIRMED', external_id: attempt.external_id, lease_expires_at: leaseExpires })
      .where(eq(jobAttempts.id, attempt.id));
    await tx
      .update(resourceReservations)
      .set({ expires_at: leaseExpires, updated_at: now })
      .where(and(eq(resourceReservations.job_id, attempt.job_id), eq(resourceReservations.worker_id, workerId), eq(resourceReservations.active, true)));
    await tx
      .update(jobs)
      .set({ state: 'RUNNING', assigned_worker_id: workerId, updated_at: now })
      .where(and(eq(jobs.id, attempt.job_id), eq(jobs.state, 'STARTING')));
    await tx
      .update(workers)
      .set({ state: 'BUSY', updated_at: now })
      .where(eq(workers.id, workerId));
    await tx.insert(jobEvents).values({
      job_id: attempt.job_id,
      event_type: 'attempt.started',
      detail: { attempt_id: attemptId, worker_id: workerId, generation: input.generation },
      occurred_at: now,
    });
    return {
      attempt_id: attempt.attempt_id,
      generation: attempt.generation,
      state: 'CONFIRMED',
      lease_expires_at: leaseExpires.toISOString(),
      idempotent: false,
    };
  });
}

/** Renew the lease of a running attempt (fenced by generation). */
export async function leaseAttempt(workerId: string, attemptId: string, input: LeaseInput) {
  const now = new Date();
  const [attempt] = await db
    .select()
    .from(jobAttempts)
    .where(and(eq(jobAttempts.attempt_id, attemptId), eq(jobAttempts.worker_id, workerId)))
    .limit(1);
  if (!attempt) throw error(404, 'attempt not found for this node');
  if (attempt.generation !== input.generation) throw error(409, 'attempt generation mismatch');
  if (attempt.state !== 'RUNNING' && attempt.state !== 'CONFIRMED') {
    throw error(409, `cannot renew lease in state ${attempt.state}`);
  }
  const leaseExpires = new Date(now.getTime() + LEASE_RENEW_MS);
  const wantsCancel = input.want_cancel === true;
  const wantsCheckpoint = input.want_checkpoint === true;
  await db
    .update(jobAttempts)
    .set({ lease_expires_at: leaseExpires, state: attempt.state === 'CONFIRMED' ? 'RUNNING' : attempt.state })
    .where(eq(jobAttempts.id, attempt.id));
  await db
    .update(resourceReservations)
    .set({ expires_at: leaseExpires, updated_at: now })
    .where(and(eq(resourceReservations.job_id, attempt.job_id), eq(resourceReservations.worker_id, workerId), eq(resourceReservations.active, true)));
  const [job] = await db.select().from(jobs).where(eq(jobs.id, attempt.job_id)).limit(1);
  const cancelRequested = wantsCancel || job?.state === 'CANCELLING';
  if (wantsCancel && job && job.state === 'RUNNING') {
    await db.update(jobs).set({ state: 'CANCELLING', updated_at: now }).where(eq(jobs.id, job.id));
  }
  return {
    attempt_id: attempt.attempt_id,
    generation: attempt.generation,
    state: attempt.state === 'CONFIRMED' ? 'RUNNING' : attempt.state,
    lease_expires_at: leaseExpires.toISOString(),
    continue: !cancelRequested,
    want_cancel: cancelRequested,
    want_checkpoint: wantsCheckpoint,
  };
}

/** Sweep offers whose lease expired (called by heartbeat/claim opportunistically). */
export async function expireOffers(workerId: string): Promise<number> {
  const now = new Date();
  return db.transaction(async (tx) => {
    const stale = await tx
      .select({ id: jobAttempts.id })
      .from(jobAttempts)
      .where(and(eq(jobAttempts.worker_id, workerId), eq(jobAttempts.state, 'OFFERED'), lte(jobAttempts.lease_expires_at, now)));
    await expireStaleOffers(tx, workerId, now);
    return stale.length;
  });
}

/** JSON response helper for empty claim results: 204 + Retry-After. */
export function noContent(): Response {
  return new Response(null, { status: 204, headers: { 'Retry-After': String(CLAIM_RETRY_AFTER_SEC) } });
}

/** JSON error wrapper used by attempt routes for consistent codes. */
export function attemptJson(body: unknown, status = 200): Response {
  return json(body, { status });
}
