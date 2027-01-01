/**
 * File: tests/telemetry-db.test.ts
 * Purpose: PR07 DB proof — batch ingest dedupes by (attempt, stream, seq) and
 *          writes one outbox row per accepted event in the same transaction;
 *          artifact upload stores sha256; finish closes attempt/job/worker and
 *          enqueues attempt_finished. Outbox stays pending when ClearML is not
 *          configured (no fake success).
 * Backlinks: src/lib/server/attempts/telemetry.ts, src/lib/server/outbox/exporter.ts
 * Last: 2025-12-31
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { finishAttempt, ingestEvents, parseArtifact, parseEvents, recordArtifact } from '$lib/server/attempts/telemetry';
import { drainOutbox, syncState } from '$lib/server/outbox/exporter';

const url = process.env.DATABASE_URL || 'postgresql://ventero:ventero@localhost:5432/ventero';
let client: Client | null = null;
let ready = false;
beforeAll(async () => {
  try {
    client = new Client({ connectionString: url, connectionTimeoutMillis: 1500 });
    await client.connect();
    ready = true;
  } catch {
    ready = false;
  }
});
afterAll(async () => {
  if (client) await client.end().catch(() => {});
});

describe('PR07 telemetry against test DB', () => {
  it('parses events with bounds', () => {
    expect(parseEvents({ events: [{ stream: 'train', seq: 1, metric: 'loss', value: 0.5 }] })).toHaveLength(1);
    expect(parseEvents({ stream: 'train', batch: [{ v: 1, seq: 1, kind: 'scalar', step: 10, metric: 'loss', split: 'es', value: 0.5 }] })).toHaveLength(1);
    expect(() => parseEvents({ stream: 'train', batch: [{ v: 1, seq: 1, kind: 'scalar', metric: 'loss', value: 0.5, extra: 1 }] })).toThrow();
    expect(() => parseEvents({ events: [{ stream: 'train', seq: -1, metric: 'loss', value: 0.5 }] })).toThrow();
    expect(() => parseEvents({ events: [{ stream: 'train', seq: 1, metric: 'loss', value: 'x' }] })).toThrow();
    expect(parseArtifact({ name: 'model.bin', kind: 'checkpoint', content_base64: Buffer.from('abc').toString('base64') }).name).toBe('model.bin');
    expect(() => parseArtifact({ name: 'a b', kind: 'checkpoint', uri: 'https://x' })).toThrow();
    expect(() => parseArtifact({ name: 'x', kind: 'checkpoint' })).toThrow();
  });

  it('dedupes events, writes outbox, records artifact and closes attempt', async () => {
    if (!ready || !client) return;
    const tag = `vitest-tel-${Date.now()}`;
    const worker = await client.query(
      `insert into workers (name, discord_role_id, capability, trust_profile, queue, israfel,
         gpu_type, gpu_memory_gb, supports_bf16, state)
       values ($1,'sim','{}','TRUSTED_SMOKE','vitest-queue',true,'NVIDIA GeForce GTX 1050',8,false,'BUSY')
       returning id`,
      [tag]
    );
    const workerId = worker.rows[0].id as string;
    const job = await client.query(
      `insert into jobs (display_id, repo, project, commit_sha, manifest_json, manifest_hash, kind, trust_profile,
         image, image_digest, owner_discord_user_id, guild_id, state, state_machine, priority,
         resources, vram_gb_required, needs_bf16, origin, expires_at)
       values ($1,'cervanteslabs/gpu-smoke','vitest-project','main','{}','h','smoke','TRUSTED_SMOKE',
         'pytorch/pytorch:2.7.1-cuda12.6-cudnn9-runtime','sha256:2b59b1b91885677814f78be1f8df48a25d5dc952eb6580eaecfefca510f9afd3',
         'dev-admin','dev','RUNNING','v1',1,'{"cpu":1}'::jsonb,8,false,'API',$2)
       returning id`,
      [`VITEST-TEL-${Date.now()}`, new Date(Date.now() + 300000)]
    );
    const jobId = job.rows[0].id as string;
    const attemptId = crypto.randomUUID();
    await client.query(
      `insert into job_attempts (job_id, attempt_id, attempt_number, generation, state, worker_id, backend, started_at)
       values ($1,$2,1,1,'RUNNING',$3,'maritornes',now())`,
      [jobId, attemptId, workerId]
    );
    const events = [
      { stream: 'train', seq: 1, metric: 'loss', value: 0.9 },
      { stream: 'train', seq: 2, metric: 'loss', value: 0.8 },
    ];
    const first = await ingestEvents(attemptId, events);
    expect(first).toEqual({ accepted: 2, duplicates: 0, ack_seq: 2 });
    const again = await ingestEvents(attemptId, events);
    expect(again).toEqual({ accepted: 0, duplicates: 2, ack_seq: 2 });
    await expect(
      ingestEvents(attemptId, [{ stream: 'train', seq: 1, metric: 'loss', value: 0.1 }])
    ).rejects.toMatchObject({ status: 409 });

    const outboxRows = await client.query('select type, payload from outbox where attempt_id=$1', [attemptId]);
    expect(outboxRows.rows.filter((r) => r.type === 'clearml_export' && r.payload.kind === 'metric')).toHaveLength(2);

    const art = await recordArtifact(attemptId, jobId, parseArtifact({ name: 'model.bin', kind: 'checkpoint', content_base64: Buffer.from('abc').toString('base64') }));
    expect(art.sha256).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');

    // FINISHED requires exit 0 + results manifest matching a recorded artifact.
    await expect(finishAttempt(workerId, attemptId, { generation: 1, outcome: 'FINISHED', exit_code: 0 })).rejects.toMatchObject({ status: 422 });
    const done = await finishAttempt(workerId, attemptId, {
      generation: 1,
      outcome: 'FINISHED',
      exit_code: 0,
      summary: { tokens: 100 },
      hashes: { 'model.bin': 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' },
    });
    expect(done.state).toBe('FINISHED');
    const replay = await finishAttempt(workerId, attemptId, { generation: 1, outcome: 'FINISHED', exit_code: 0 });
    expect(replay.idempotent).toBe(true);

    const row = await client.query('select state from job_attempts where attempt_id=$1', [attemptId]);
    expect(row.rows[0].state).toBe('FINISHED');
    const jobRow = await client.query('select state from jobs where id=$1', [jobId]);
    expect(jobRow.rows[0].state).toBe('FINISHED');
    const workerRow = await client.query('select state from workers where id=$1', [workerId]);
    expect(workerRow.rows[0].state).toBe('AVAILABLE');

    // Without ClearML configured, drain must not mark rows processed.
    delete process.env.CLEARML_API_HOST;
    delete process.env.CLEARML_API_ACCESS_KEY;
    delete process.env.CLEARML_API_SECRET_KEY;
    const drained = await drainOutbox(100);
    expect(drained.processed).toBe(0);
    expect(drained.pending).toBeGreaterThanOrEqual(4);
    const state = await syncState();
    expect(state.clearml_configured).toBe(false);

    await client.query('delete from outbox where attempt_id=$1', [attemptId]);
    await client.query('delete from metric_events where attempt_id=$1', [attemptId]);
    await client.query('delete from artifact_references where attempt_id=$1', [attemptId]);
    await client.query('delete from job_events where job_id=$1', [jobId]);
    await client.query('delete from job_attempts where attempt_id=$1', [attemptId]);
    await client.query('delete from jobs where id=$1', [jobId]);
    await client.query('delete from workers where id=$1', [workerId]);
  });
});
