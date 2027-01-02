/**
 * File: src/lib/server/outbox/exporter.ts
 * Purpose: Drain unprocessed outbox rows to ClearML exactly once. The row is
 *          locked with FOR UPDATE SKIP LOCKED, shipped, then marked processed
 *          in the same transaction; a crash after the remote write before the
 *          commit re-sends with idempotent ClearML dedup keys instead of losing
 *          data. When ClearML is not configured, rows stay pending and the
 *          dashboard reports the backlog honestly.
 * Backlinks: src/lib/server/scheduler/queue.ts (ventero.outbox), src/lib/server/clearml/ingest.ts
 * Last: 2025-12-31
 */

import { and, asc, eq, isNull, lte, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '$lib/server/db';
import { clearmlSync, jobAttempts, jobs, outbox } from '$lib/db/schema';
import { getClearMLClient } from '$lib/server/clearml/client';
import { pushArtifact, pushFinished, pushScalar } from '$lib/server/clearml/ingest';
import { resolveClearMlConnection } from '$lib/server/integrations/runtime';

export interface DrainResult {
  processed: number;
  failed: number;
  pending: number;
}

/** True when the ClearML API is configured (otherwise the exporter is a no-op). */
export function clearMlConfigured(): boolean {
  return Boolean(process.env.CLEARML_API_HOST && process.env.CLEARML_API_ACCESS_KEY && process.env.CLEARML_API_SECRET_KEY);
}

/** Resolve or create the ClearML task id for a job (cached in clearml_sync). */
async function taskIdForJob(jobId: string, attemptId: string, workerId: string | null): Promise<string | null> {
  const [existing] = await db.select().from(clearmlSync).where(eq(clearmlSync.job_id, jobId)).limit(1);
  if (existing?.clearml_task_id) return existing.clearml_task_id;
  const [job] = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
  if (!job) return null;
  await resolveClearMlConnection();
  const client = getClearMLClient();
  const created = await client.request(
    'tasks.create',
    { name: job.display_id, project: null, type: 'training' },
    z.object({ id: z.string() })
  );
  await db
    .insert(clearmlSync)
    .values({
      clearml_task_id: created.id,
      job_id: jobId,
      clearml_status: job.state,
      status_updated_at: new Date(),
      job_attempt_id: attemptId,
      worker_id: workerId,
    })
    .onConflictDoNothing();
  return created.id;
}

/** Drain up to `limit` outbox rows. Rows that fail stay pending with the error in payload. */
export async function drainOutbox(limit = 100): Promise<DrainResult> {
  if (!clearMlConfigured()) {
    const [row] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(outbox)
      .where(isNull(outbox.processed_at));
    return { processed: 0, failed: 0, pending: row?.n ?? 0 };
  }
  let processed = 0;
  let failed = 0;
  const now = new Date();
  await db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(outbox)
      .where(and(isNull(outbox.processed_at), or(lte(outbox.created_at, now), isNull(outbox.created_at))))
      .orderBy(asc(outbox.created_at))
      .limit(limit)
      .for('update', { skipLocked: true });
    for (const row of rows) {
      try {
        const [attempt] = await tx
          .select({ job_id: jobAttempts.job_id, worker_id: jobAttempts.worker_id })
          .from(jobAttempts)
          .where(eq(jobAttempts.attempt_id, row.attempt_id))
          .limit(1);
        if (!attempt) {
          await tx.update(outbox).set({ processed_at: new Date() }).where(eq(outbox.id, row.id));
          processed += 1;
          continue;
        }
        const taskId = await taskIdForJob(attempt.job_id, row.attempt_id, attempt.worker_id);
        if (!taskId) throw new Error('missing job for outbox attempt');
        const payload = row.payload as Record<string, unknown>;
        // New rows use the plan's single `clearml_export` type with a payload
        // `kind`; legacy metric/artifact/attempt_finished rows still drain.
        const kind = row.type === 'clearml_export' ? String(payload.kind ?? '') : row.type;
        if (kind === 'metric') {
          await pushScalar(
            taskId,
            {
              metric: String(payload.metric),
              stream: String(payload.stream),
              seq: Number(payload.seq),
              step: payload.step == null ? null : Number(payload.step),
              split: payload.split == null ? null : String(payload.split),
              value: Number(payload.value),
            },
            row.created_at.getTime()
          );
        } else if (kind === 'artifact') {
          await pushArtifact(taskId, {
            name: String(payload.name),
            kind: String(payload.artifact_kind ?? payload.kind),
            uri: String(payload.uri),
            size_bytes: payload.size_bytes == null ? null : Number(payload.size_bytes),
            sha256: payload.sha256 == null ? null : String(payload.sha256),
          });
        } else if (row.type === 'attempt_finished' || kind === 'attempt_finished') {
          await pushFinished(taskId, {
            outcome: String(payload.outcome),
            exit_code: payload.exit_code == null ? null : Number(payload.exit_code),
            job_id: String(payload.job_id),
          });
          await db
            .update(clearmlSync)
            .set({ clearml_status: String(payload.outcome), status_updated_at: new Date() })
            .where(eq(clearmlSync.job_id, attempt.job_id));
        }
        await tx.update(outbox).set({ processed_at: new Date() }).where(eq(outbox.id, row.id));
        processed += 1;
      } catch (err) {
        failed += 1;
        await tx
          .update(outbox)
          .set({
            payload: {
              ...(row.payload as Record<string, unknown>),
              last_error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
            },
          })
          .where(eq(outbox.id, row.id));
      }
    }
  });
  const [pending] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(outbox)
    .where(isNull(outbox.processed_at));
  return { processed, failed, pending: pending?.n ?? 0 };
}

/** Dashboard snapshot: queued metrics plus ClearML sync rows. */
export async function syncState() {
  const [pending] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(outbox)
    .where(isNull(outbox.processed_at));
  const [done] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(outbox)
    .where(sql`${outbox.processed_at} is not null`);
  const syncRows = await db.select().from(clearmlSync).orderBy(asc(clearmlSync.status_updated_at)).limit(50);
  return {
    outbox: { pending: pending?.n ?? 0, processed: done?.n ?? 0 },
    clearml_configured: clearMlConfigured(),
    tasks: syncRows.map((s) => ({
      clearml_task_id: s.clearml_task_id,
      job_id: s.job_id,
      status: s.clearml_status,
      updated_at: s.status_updated_at.toISOString(),
      worker_id: s.worker_id,
    })),
  };
}
