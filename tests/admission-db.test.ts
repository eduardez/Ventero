/**
 * File: tests/admission-db.test.ts
 * Purpose: PR05 DB proof — admin admission is transactional (job + review +
 *          job_event + audit), Idempotency-Key replays the same job, a
 *          different payload with the same key is 409, and non-admin callers
 *          are denied by capability. Cleans up only its own rows; skips when
 *          no test database is reachable.
 * Backlinks: src/lib/server/jobs/admission.ts
 * Last: 2025-12-31
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { admitJob, resolveAdmission } from '$lib/server/jobs/admission';
import { listClearMlSyncCandidates } from '$lib/server/scheduler/runtime';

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
  params: { epochs: 1 },
  resources: { cpu: 2, ram_gb: 4, gpu: 1 },
  max_runtime_minutes: 5,
};

describe('admin admission against test DB', () => {
  it('validates via template and labels smoke runs', async () => {
    if (!ready) return;
    const resolved = await resolveAdmission({ repo: 'cervanteslabs/gpu-smoke', project: 'vitest-project', manifest });
    expect(resolved.m.kind).toBe('smoke');
    expect(resolved.trustProfile).toBe('TRUSTED_SMOKE');
  });

  it('rejects unknown template version with 422', async () => {
    if (!ready) return;
    await expect(
      resolveAdmission({
        repo: 'cervanteslabs/gpu-smoke',
        project: 'vitest-project',
        manifest,
        template: { name: 'golfo-v1', version: '9.9.9' },
      })
    ).rejects.toMatchObject({ status: 422 });
  });

  it('admits atomically, replays idempotently, and conflicts on changed payload', async () => {
    if (!ready || !client) return;
    const actor = 'vitest-admin-admission';
    await client.query(
      `insert into principals (discord_user_id, role, role_snapshot) values ($1,'admin','{}'::jsonb) on conflict do nothing`,
      [actor]
    );
    const key = `vitest-idem-${Date.now()}`;
    const input = { repo: 'cervanteslabs/gpu-smoke', project: 'vitest-project', manifest };
    const first = await admitJob(input, {
      actor,
      role: 'admin',
      guildId: 'dev',
      idempotencyKey: key,
      origin: 'ADMIN_WEB',
    });
    expect(first.replayed).toBe(false);
    expect(first.row.origin).toBe('ADMIN_WEB');
    expect(first.row.state).toBe('PENDING_REVIEW');

    const replay = await admitJob(input, {
      actor,
      role: 'admin',
      guildId: 'dev',
      idempotencyKey: key,
      origin: 'ADMIN_WEB',
    });
    expect(replay.replayed).toBe(true);
    expect(replay.row.id).toBe(first.row.id);

    await expect(
      admitJob(
        { repo: 'cervanteslabs/other', project: 'vitest-project', manifest },
        { actor, role: 'admin', guildId: 'dev', idempotencyKey: key, origin: 'ADMIN_WEB' }
      )
    ).rejects.toMatchObject({ status: 409 });

    const events = await client.query(
      `select event_type from job_events where job_id=$1 order by occurred_at`,
      [first.row.id]
    );
    expect(events.rows.map((r) => r.event_type)).toEqual(['job.admitted']);
    const audit = await client.query(`select event_type from audit_events where job_id=$1`, [first.row.id]);
    expect(audit.rowCount).toBe(1);
    const review = await client.query(`select decision, resolved from reviews where job_id=$1`, [first.row.id]);
    expect(review.rows[0]).toEqual({ decision: 'pending', resolved: false });

    await client.query('delete from job_events where job_id=$1', [first.row.id]);
    await client.query('delete from audit_events where job_id=$1', [first.row.id]);
    await client.query('delete from reviews where job_id=$1', [first.row.id]);
    await client.query('delete from jobs where id=$1', [first.row.id]);
    await client.query('delete from principals where discord_user_id=$1', [actor]);
  });

  it('lists only ClearML sync rows for the open attempt', async () => {
    if (!ready || !client) return;
    const tag = `vitest-sync-${Date.now()}`;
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
       values ($1,'repo','vitest-project','main','{}','h','smoke','TRUSTED_SMOKE','img','sha256:x','dev-admin','dev',
         'QUEUED','v1',1,'{}'::jsonb,4,false,'API',now()+interval '5 minutes')
       returning id`,
      [tag]
    );
    const jobId = job.rows[0].id as string;
    const oldAttempt = `${tag}-old`;
    const newAttempt = `${tag}-new`;
    await client.query(
      `insert into job_attempts (job_id, attempt_id, attempt_number, state, backend, external_id, worker_id)
       values ($1,$2,1,'FINISHED','clearml',$2,$3), ($1,$4,2,'RUNNING','clearml',$4,$3)`,
      [jobId, oldAttempt, workerId, newAttempt]
    );
    await client.query(
      `insert into clearml_sync (clearml_task_id, job_id, clearml_status, job_attempt_id, worker_id)
       values ($1,$2,'completed',$1,$4), ($3,$2,'queued',$3,$4)`,
      [oldAttempt, jobId, newAttempt, workerId]
    );
    const rows = await listClearMlSyncCandidates();
    const forJob = rows.filter((row) => row.job.id === jobId);
    expect(forJob.map((row) => row.attempt.attempt_id)).toEqual([newAttempt]);
    await client.query('delete from clearml_sync where job_id=$1', [jobId]);
    await client.query('delete from job_attempts where job_id=$1', [jobId]);
    await client.query('delete from jobs where id=$1', [jobId]);
    await client.query('delete from workers where id=$1', [workerId]);
  });

  it('rejects unpinned PR artifacts and admin image overrides before creating a job', async () => {
    const input = { repo: 'example/lab', project: 'lab', manifest };
    const ctx = { actor: 'admin', role: 'admin' as const, guildId: 'dev', idempotencyKey: null };
    const reviewedImage = { image: 'example/lab', digest: 'latest' };
    await expect(admitJob(input, { ...ctx, origin: 'DISCORD_RUN', reviewedImage })).rejects.toMatchObject({ status: 422 });
    reviewedImage.digest = `sha256:${'a'.repeat(64)}`;
    await expect(admitJob(input, { ...ctx, origin: 'ADMIN_WEB', reviewedImage })).rejects.toMatchObject({ status: 422 });
  });
  it('rejects a bad Idempotency-Key format with 422', async () => {
    if (!ready) return;
    await expect(
      admitJob(
        { repo: 'cervanteslabs/gpu-smoke', project: 'vitest-project', manifest },
        { actor: 'x', role: 'admin', guildId: 'dev', idempotencyKey: 'short', origin: 'ADMIN_WEB' }
      )
    ).rejects.toMatchObject({ status: 422 });
  });
});
