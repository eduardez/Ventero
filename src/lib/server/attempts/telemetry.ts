/**
 * File: src/lib/server/attempts/telemetry.ts
 * Purpose: PR07 node telemetry ingestion and attempt completion. Events are
 *          appended to metric_events (dedupe by attempt/stream/seq) and an
 *          outbox row is inserted in the same transaction so the exporter can
 *          ship them to ClearML exactly once; artifacts are recorded as metadata
 *          with bounded inline content; finish closes attempt/job/worker and
 *          enqueues the terminal outbox event.
 * Backlinks: src/routes/api/v1/attempts/[id]/**, src/lib/server/outbox/exporter.ts
 * Last: 2025-12-31
 */

import { error } from '@sveltejs/kit';
import { and, eq, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { db } from '$lib/server/db';
import {
  artifactReferences,
  jobAttempts,
  jobEvents,
  jobs,
  metricEvents,
  outbox,
  resourceReservations,
  workers,
} from '$lib/db/schema';

export const MAX_EVENTS_PER_BATCH = 100;
export const MAX_EVENTS_BYTES = 64 * 1024;
export const MAX_ARTIFACT_BYTES = 64 * 1024;
export const TERMINAL_ATTEMPT_STATES = ['FINISHED', 'FAILED', 'CANCELLED', 'EXPIRED'] as const;

interface RawEvent {
  stream: string;
  seq: number;
  step?: number;
  metric: string;
  split?: string;
  value: number;
  kind?: string;
}

const EVENT_KEYS = new Set(['v', 'seq', 'kind', 'step', 'metric', 'split', 'value', 'stream']);
const STREAM_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const METRIC_RE = /^[A-Za-z0-9._:/ -]{1,128}$/;

function parseOneEvent(raw: unknown, fallbackStream?: string): RawEvent {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw error(422, 'event must be an object');
  const e = raw as Record<string, unknown>;
  for (const key of Object.keys(e)) {
    if (!EVENT_KEYS.has(key)) throw error(422, `unexpected event field: ${key}`);
  }
  if (e.v !== undefined && e.v !== 1) throw error(422, 'event.v must be 1');
  const stream = typeof e.stream === 'string' ? e.stream : fallbackStream;
  if (typeof stream !== 'string' || !STREAM_RE.test(stream)) throw error(422, 'event.stream is invalid');
  if (e.kind !== undefined && typeof e.kind !== 'string') throw error(422, 'event.kind must be a string');
  if (typeof e.metric !== 'string' || !METRIC_RE.test(e.metric)) throw error(422, 'event.metric is invalid');
  if (typeof e.seq !== 'number' || !Number.isInteger(e.seq) || e.seq < 0) {
    throw error(422, 'event.seq must be a non-negative integer');
  }
  if (typeof e.value !== 'number' || !Number.isFinite(e.value)) {
    throw error(422, 'event.value must be a finite number');
  }
  if (e.step !== undefined && (typeof e.step !== 'number' || !Number.isInteger(e.step))) {
    throw error(422, 'event.step must be an integer');
  }
  if (e.split !== undefined && typeof e.split !== 'string') throw error(422, 'event.split must be a string');
  return {
    stream,
    seq: e.seq,
    step: e.step as number | undefined,
    metric: e.metric,
    split: typeof e.split === 'string' ? e.split.slice(0, 32) : undefined,
    value: e.value,
    kind: typeof e.kind === 'string' ? e.kind : undefined,
  };
}

/**
 * Parse a bounded event batch. Accepted forms:
 * - `{batch:[{v,seq,kind,step,metric,split,value}], stream}` (plan §6 contract)
 * - `{events:[{stream,seq,metric,value,...}]}` (legacy node form)
 */
export function parseEvents(body: unknown): RawEvent[] {
  let list: unknown;
  let fallbackStream: string | undefined;
  if (Array.isArray(body)) {
    list = body;
  } else if (body && typeof body === 'object' && 'batch' in body) {
    const b = body as Record<string, unknown>;
    for (const key of Object.keys(b)) {
      if (key !== 'batch' && key !== 'stream') throw error(422, `unexpected batch field: ${key}`);
    }
    if (typeof b.stream !== 'string' || !STREAM_RE.test(b.stream)) throw error(422, 'batch.stream is invalid');
    fallbackStream = b.stream;
    list = b.batch;
  } else if (body && typeof body === 'object' && 'events' in body) {
    const b = body as Record<string, unknown>;
    for (const key of Object.keys(b)) {
      if (key !== 'events') throw error(422, `unexpected field: ${key}`);
    }
    list = b.events;
  } else {
    throw error(422, 'events must be an array or {batch, stream}');
  }
  if (!Array.isArray(list)) throw error(422, 'events must be an array');
  if (list.length > MAX_EVENTS_PER_BATCH) throw error(413, `at most ${MAX_EVENTS_PER_BATCH} events per batch`);
  return list.map((raw) => parseOneEvent(raw, fallbackStream));
}

/** Highest contiguous sequence number for (attempt, stream); -1 when empty. */
async function contiguousAck(tx: Pick<typeof db, 'select'>, attemptId: string, stream: string): Promise<number> {
  const rows = await tx
    .select({ seq: metricEvents.seq })
    .from(metricEvents)
    .where(and(eq(metricEvents.attempt_id, attemptId), eq(metricEvents.stream, stream)))
    .orderBy(metricEvents.seq);
  if (rows.length === 0) return -1;
  let ack = rows[0].seq;
  for (let i = 1; i < rows.length; i += 1) {
    if (rows[i].seq !== ack + 1) break;
    ack = rows[i].seq;
  }
  return ack;
}

/** Append deduplicated metric events + outbox rows in one transaction. */
export async function ingestEvents(
  attemptId: string,
  events: RawEvent[]
): Promise<{ accepted: number; duplicates: number; ack_seq: number }> {
  if (events.length === 0) return { accepted: 0, duplicates: 0, ack_seq: -1 };
  const stream = events[0].stream;
  return db.transaction(async (tx) => {
    let accepted = 0;
    let duplicates = 0;
    for (const e of events) {
      // Same (attempt, stream, seq) with different content is a conflict.
      const [existing] = await tx
        .select()
        .from(metricEvents)
        .where(
          and(
            eq(metricEvents.attempt_id, attemptId),
            eq(metricEvents.stream, e.stream),
            eq(metricEvents.seq, e.seq)
          )
        )
        .limit(1);
      if (existing) {
        const same =
          existing.metric === e.metric &&
          Number(existing.value) === e.value &&
          (existing.step ?? null) === (e.step ?? null) &&
          (existing.split ?? null) === (e.split ?? null);
        if (!same) throw error(409, `event conflict for stream=${e.stream} seq=${e.seq}`);
        duplicates += 1;
        continue;
      }
      await tx.insert(metricEvents).values({
        attempt_id: attemptId,
        stream: e.stream,
        seq: e.seq,
        step: e.step ?? null,
        metric: e.metric,
        split: e.split ?? null,
        value: String(e.value),
      });
      accepted += 1;
      await tx.insert(outbox).values({
        attempt_id: attemptId,
        type: 'clearml_export',
        payload: {
          kind: 'metric',
          stream: e.stream,
          seq: e.seq,
          step: e.step ?? null,
          metric: e.metric,
          split: e.split ?? null,
          value: e.value,
        },
      });
    }
    // ACK the contiguous prefix; a gap keeps the ACK at the last complete seq.
    const ackSeqs = await Promise.all(
      [...new Set(events.map((e) => e.stream))].map(async (st) => ({ st, ack: await contiguousAck(tx, attemptId, st) }))
    );
    const ack_seq = ackSeqs.find((a) => a.st === stream)?.ack ?? -1;
    return { accepted, duplicates, ack_seq };
  });
}

/** Streaming artifact upload passed as JSON metadata (base64 inline limited). */
export interface ArtifactUpload {
  name: string;
  kind: string;
  content_base64?: string;
  uri?: string;
  content_type?: string;
}

export function parseArtifact(body: unknown): ArtifactUpload {
  if (!body || typeof body !== 'object') throw error(422, 'artifact body must be an object');
  const b: Record<string, unknown> = Object.fromEntries(Object.entries(body));
  if (typeof b.name !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(b.name)) throw error(422, 'artifact name is invalid');
  if (typeof b.kind !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(b.kind)) throw error(422, 'artifact kind is invalid');
  let contentBase64: string | undefined;
  if (typeof b.content_base64 === 'string') {
    contentBase64 = b.content_base64;
    if (Buffer.byteLength(contentBase64, 'base64') > MAX_ARTIFACT_BYTES) throw error(413, 'artifact exceeds inline limit');
  }
  const uri = typeof b.uri === 'string' && /^[a-z][a-z0-9+.-]*:\/\//i.test(b.uri) ? b.uri.slice(0, 1024) : undefined;
  if (!contentBase64 && !uri) throw error(422, 'artifact needs content_base64 or uri');
  const contentType =
    typeof b.content_type === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(b.content_type)
      ? b.content_type
      : 'application/octet-stream';
  return { name: b.name, kind: b.kind, content_base64: contentBase64, uri, content_type: contentType };
}

/** Record one artifact, compute sha256 when inline, and queue outbox sync. */
export async function recordArtifact(attemptId: string, jobId: string, upload: ArtifactUpload) {
  const bytes = upload.content_base64 ? Buffer.from(upload.content_base64, 'base64') : null;
  const sha = bytes ? createHash('sha256').update(bytes).digest('hex') : null;
  const uri = bytes ? `data:${upload.content_type};base64,${bytes.toString('base64')}` : upload.uri!;
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(artifactReferences)
      .values({
        job_id: jobId,
        attempt_id: attemptId,
        kind: upload.kind,
        name: upload.name,
        uri,
        size_bytes: bytes ? bytes.length : null,
        sha256: sha,
      })
      .returning();
    await tx.insert(outbox).values({
      attempt_id: attemptId,
      type: 'clearml_export',
      payload: { kind: 'artifact', name: upload.name, artifact_kind: upload.kind, uri, size_bytes: bytes?.length ?? null, sha256: sha },
    });
    return row;
  });
}

export interface FinishInput {
  generation: number;
  outcome: 'FINISHED' | 'FAILED' | 'CANCELLED';
  exit_code?: number | null;
  error?: string | null;
  summary?: Record<string, unknown> | null;
  hashes?: Record<string, string> | null;
}

/** Close a running attempt: state, job terminal state, worker and reservation release. */
export async function finishAttempt(workerId: string, attemptId: string, input: FinishInput) {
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
    if ((TERMINAL_ATTEMPT_STATES as readonly string[]).includes(attempt.state)) {
      return { attempt_id: attemptId, state: attempt.state, idempotent: true };
    }
    // Spec §4.7: finalize only after process exit and results-manifest validation.
    if (input.outcome === 'FINISHED') {
      if (input.exit_code !== 0) throw error(422, 'FINISHED requires exit_code 0');
      const hashes = input.hashes ?? null;
      if (!hashes || Object.keys(hashes).length === 0) {
        throw error(422, 'FINISHED requires a results manifest (hashes)');
      }
      const artifacts = await tx
        .select({ name: artifactReferences.name, sha256: artifactReferences.sha256 })
        .from(artifactReferences)
        .where(eq(artifactReferences.attempt_id, attemptId));
      for (const [name, digest] of Object.entries(hashes)) {
        const normalized = digest.replace(/^sha256:/, '');
        if (!/^[a-f0-9]{64}$/.test(normalized)) throw error(422, `hash for ${name} is not sha256 hex`);
        const match = artifacts.find((a) => a.name === name && a.sha256 === normalized);
        if (!match) throw error(422, `results manifest references unknown artifact ${name}`);
      }
    }
    const state = input.outcome;
    await tx
      .update(jobAttempts)
      .set({ state, outcome: input.outcome, error: input.error ?? null, ended_at: now, lease_expires_at: now })
      .where(eq(jobAttempts.id, attempt.id));
    await tx
      .update(resourceReservations)
      .set({ active: false, updated_at: now })
      .where(and(eq(resourceReservations.job_id, attempt.job_id), eq(resourceReservations.worker_id, workerId), eq(resourceReservations.active, true)));
    await tx.update(workers).set({ state: 'AVAILABLE', updated_at: now }).where(eq(workers.id, workerId));
    const jobState = input.outcome === 'FINISHED' ? 'FINISHED' : 'FAILED';
    await tx.update(jobs).set({ state: jobState, updated_at: now }).where(eq(jobs.id, attempt.job_id));
    await tx.insert(jobEvents).values({
      job_id: attempt.job_id,
      event_type: `attempt.${input.outcome.toLowerCase()}`,
      detail: {
        attempt_id: attemptId,
        worker_id: workerId,
        exit_code: input.exit_code ?? null,
        error: input.error ?? null,
        summary: input.summary ?? null,
        hashes: input.hashes ?? null,
      },
      occurred_at: now,
    });
    await tx.insert(outbox).values({
      attempt_id: attemptId,
      type: 'clearml_export',
      payload: {
        kind: 'attempt_finished',
        outcome: input.outcome,
        exit_code: input.exit_code ?? null,
        job_id: attempt.job_id,
        summary: input.summary ?? null,
        hashes: input.hashes ?? null,
      },
    });
    return { attempt_id: attemptId, state, idempotent: false };
  });
}

/** Resolve the job id for an attempt already scoped to the worker. */
export async function jobIdForAttempt(workerId: string, attemptId: string): Promise<string> {
  const [row] = await db
    .select({ job_id: jobAttempts.job_id })
    .from(jobAttempts)
    .where(and(eq(jobAttempts.attempt_id, attemptId), eq(jobAttempts.worker_id, workerId)))
    .limit(1);
  if (!row) throw error(404, 'attempt not found for this node');
  return row.job_id;
}

/** Count pending outbox rows for sync state UI. */
export async function outboxPendingCount(): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(outbox)
    .where(sql`${outbox.processed_at} is null`);
  return row?.n ?? 0;
}
