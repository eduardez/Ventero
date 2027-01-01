/**
 * File: tests/lease-heartbeat-db.test.ts
 * Purpose: PR06 DB proof — CONFIRMED→RUNNING on lease, lease wants cancel and
 *          checkpoint echoed with `continue`, and a 120 s heartbeat silence
 *          marks the worker OFFLINE and a started attempt UNCERTAIN (never
 *          free). Skips without Postgres; deletes only its own rows.
 * Backlinks: src/lib/server/attempts/service.ts, src/lib/server/scheduler/runtime.ts
 * Last: 2025-12-31
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { leaseAttempt, startAttempt } from '$lib/server/attempts/service';
import { reconcileOnce } from '$lib/server/scheduler/runtime';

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

describe('lease desires and heartbeat timeout', () => {
  it('runs CONFIRMED→RUNNING on lease and returns cancel/checkpoint desires', async () => {
    if (!ready || !client) return;
    const tag = `vitest-lease-${Date.now()}`;
    const w = await client.query(
      `insert into workers (name, discord_role_id, capability, trust_profile, queue, israfel,
         gpu_type, gpu_memory_gb, supports_bf16, state)
       values ($1,'sim','{}','TRUSTED_SMOKE','vitest-queue',true,'NVIDIA GeForce GTX 1050',8,false,'AVAILABLE')
       returning id`,
      [tag]
    );
    const workerId = w.rows[0].id as string;
    const j = await client.query(
      `insert into jobs (display_id, repo, project, commit_sha, manifest_json, manifest_hash, kind, trust_profile,
         image, image_digest, owner_discord_user_id, guild_id, state, state_machine, priority,
         resources, vram_gb_required, needs_bf16, origin, expires_at)
       values ($1,'cervanteslabs/gpu-smoke','vitest-project','main','{}','h','smoke','TRUSTED_SMOKE',
         'pytorch/pytorch:2.7.1-cuda12.6-cudnn9-runtime','sha256:2b59b1b91885677814f78be1f8df48a25d5dc952eb6580eaecfefca510f9afd3',
         'dev-admin','dev','STARTING','v1',1,'{"cpu":1}'::jsonb,5,false,'API',$2)
       returning id`,
      [`VITEST-LEASE-${Date.now()}`, new Date(Date.now() + 300000)]
    );
    const jobId = j.rows[0].id as string;
    const attemptId = crypto.randomUUID();
    await client.query(
      `insert into job_attempts (job_id, attempt_id, attempt_number, generation, state, worker_id, backend, started_at, lease_expires_at)
       values ($1,$2,1,1,'OFFERED',$3,'maritornes',now(), now() + interval '60 seconds')`,
      [jobId, attemptId, workerId]
    );
    const started = await startAttempt(workerId, attemptId, { generation: 1 });
    expect(started.state).toBe('CONFIRMED');
    const lease = await leaseAttempt(workerId, attemptId, { generation: 1, want_cancel: true, want_checkpoint: true });
    expect(lease.state).toBe('RUNNING');
    expect(lease.continue).toBe(false);
    expect(lease.want_cancel).toBe(true);
    expect(lease.want_checkpoint).toBe(true);
    const jobRow = await client.query('select state from jobs where id=$1', [jobId]);
    expect(jobRow.rows[0].state).toBe('CANCELLING');

    // Heartbeat silence: worker OFFLINE, started attempt UNCERTAIN.
    await client.query(`update workers set state='BUSY', last_heartbeat_at = now() - interval '3 minutes' where id=$1`, [workerId]);
    const res = await reconcileOnce(new Date());
    expect(res.offlineWorkers).toBeGreaterThanOrEqual(1);
    const wRow = await client.query('select state from workers where id=$1', [workerId]);
    expect(wRow.rows[0].state).toBe('OFFLINE');
    const aRow = await client.query('select state from job_attempts where attempt_id=$1', [attemptId]);
    expect(aRow.rows[0].state).toBe('UNCERTAIN');

    await client.query('delete from resource_reservations where worker_id=$1', [workerId]);
    await client.query('delete from job_attempts where worker_id=$1', [workerId]);
    await client.query('delete from job_events where job_id=$1', [jobId]);
    await client.query('delete from jobs where id=$1', [jobId]);
    await client.query('delete from workers where id=$1', [workerId]);
  });
});
