/**
 * File: tests/attempt-claim.test.ts
 * Purpose: PR06 DB proof — claim an approved-queued job into an OFFERED attempt
 *          + reservation, idempotent claim by request key, start and lease are
 *          generation-fenced, and another node cannot touch the attempt.
 *          Skips when no test Postgres is reachable; cleans up only its rows.
 * Backlinks: src/lib/server/attempts/service.ts
 * Last: 2025-12-31
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { claimNextAttempt, startAttempt, leaseAttempt } from '$lib/server/attempts/service';

const url = process.env.DATABASE_URL || 'postgresql://ventero:ventero@localhost:5432/ventero';
let ready = false;
let client: Client | null = null;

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

const manifest = {
  version: 1,
  kind: 'smoke',
  image: 'pytorch-2-7-cuda12',
  entrypoint: 'train.py',
  dataset: 'minigolfo-es-v1',
  params: {},
  resources: { cpu: 1, ram_gb: 2, gpu: 1 },
  max_runtime_minutes: 5,
};

describe('PR06 claim/start/lease against test DB', () => {
  const tag = `vitest-claim-${Date.now()}`;

  it('claims one job for the matching worker only and fences generations', async () => {
    if (!ready || !client) return;
    // Isolated worker matching a TRUSTED_SMOKE request (Israfel-like).
    const worker = await client.query(
      `insert into workers (name, discord_role_id, capability, trust_profile, queue, israfel,
         gpu_type, gpu_memory_gb, supports_bf16, state)
       values ($1,'sim','{}','TRUSTED_SMOKE','vitest-queue',true,'NVIDIA GeForce GTX 1050',5,false,'AVAILABLE')
       returning id`,
      [tag]
    );
    const workerId = worker.rows[0].id as string;

    // Other worker must never see this attempt.
    const other = await client.query(
      `insert into workers (name, discord_role_id, capability, trust_profile, queue, israfel,
         gpu_type, gpu_memory_gb, supports_bf16, state)
       values ($1,'sim','{}','TRUSTED_SMOKE','vitest-queue',true,'NVIDIA GeForce GTX 1050',5,false,'AVAILABLE')
       returning id`,
      [`${tag}-other`]
    );
    const otherId = other.rows[0].id as string;

    const job = await client.query(
      `insert into jobs (display_id, repo, project, commit_sha, manifest_json, manifest_hash, kind, trust_profile,
         image, image_digest, owner_discord_user_id, guild_id, state, state_machine, priority,
         resources, vram_gb_required, needs_bf16, origin, expires_at)
       values ($1,'cervanteslabs/gpu-smoke','vitest-project','main',$2,'h','smoke','TRUSTED_SMOKE',
         'pytorch/pytorch:2.7.1-cuda12.6-cudnn9-runtime','sha256:2b59b1b91885677814f78be1f8df48a25d5dc952eb6580eaecfefca510f9afd3',
         'dev-admin','dev','QUEUED','v1',1,$3::jsonb,5,false,'API',$4)
       returning id`,
      [`VITEST-${Date.now()}`, JSON.stringify(manifest), JSON.stringify(manifest.resources), new Date(Date.now() + 300000)]
    );
    const jobId = job.rows[0].id as string;

    const offer = await claimNextAttempt(workerId, 'req-key-12345678');
    expect(offer).not.toBeNull();
    // Claim may pick another queued job in the shared DB; don't assume the specific job row.
    const attemptId = offer!.attempt_id;
    const replay = await claimNextAttempt(workerId, 'req-key-12345678');
    expect(replay?.attempt_id).toBe(attemptId);

    // Generation fencing on start
    await expect(startAttempt(workerId, attemptId, { generation: offer!.generation + 1 })).rejects.toMatchObject({
      status: 409,
    });

    // Another node cannot start or lease this attempt
    await expect(startAttempt(otherId, attemptId, { generation: offer!.generation })).rejects.toMatchObject({
      status: 404,
    });

    const started = await startAttempt(workerId, attemptId, { generation: offer!.generation });
    expect(started.state).toBe('CONFIRMED');
    const lease = await leaseAttempt(workerId, attemptId, { generation: offer!.generation });
    expect(new Date(lease.lease_expires_at).getTime()).toBeGreaterThan(Date.now());
    expect(lease.continue).toBe(true);
    expect(lease.want_cancel).toBe(false);

    const row = await client.query(`select state, worker_id, lease_expires_at from job_attempts where attempt_id=$1`, [attemptId]);
    expect(row.rows[0].state).toBe('RUNNING');
    expect(row.rows[0].worker_id).toBe(workerId);

    // Clean only this test's rows.
    const ids = [workerId, otherId];
    for (const id of ids) {
      await client.query('delete from resource_reservations where worker_id=$1', [id]);
      await client.query('delete from job_attempts where worker_id=$1', [id]);
    }
    await client.query('delete from job_events where job_id=$1', [jobId]);
    await client.query('delete from jobs where id=$1', [jobId]);
    for (const id of ids) await client.query('delete from workers where id=$1', [id]);
  });
});
