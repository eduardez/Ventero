/**
 * File: tests/lease-heartbeat-db.test.ts
 * Purpose: DB proof that heartbeat silence still marks a worker OFFLINE, while
 *          retired offer/lease attempts stay read-only history and expired
 *          simulation reservations are released. Skips without Postgres;
 *          deletes only its own rows.
 * Backlinks: src/lib/server/scheduler/runtime.ts
 * Last: 2027-01-01
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { reconcileOnce } from "$lib/server/scheduler/runtime";

const url =
  process.env.DATABASE_URL ||
  "postgresql://ventero:ventero@localhost:5432/ventero";
let client: Client | null = null;
let ready = false;

beforeAll(async () => {
  try {
    client = new Client({
      connectionString: url,
      connectionTimeoutMillis: 1500,
    });
    await client.connect();
    ready = true;
  } catch {
    ready = false;
  }
});
afterAll(async () => {
  if (client) await client.end().catch(() => {});
});

describe("heartbeat timeout with retired offer/lease scheduler", () => {
  it("marks silent workers OFFLINE without mutating historic attempt state", async () => {
    if (!ready || !client) return;
    const tag = `vitest-lease-${Date.now()}`;
    const w = await client.query(
      `insert into workers (name, discord_role_id, capability, trust_profile, queue, israfel,
         gpu_type, gpu_memory_gb, supports_bf16, state, last_heartbeat_at)
       values ($1,'sim','{}','TRUSTED_SMOKE','vitest-queue',true,'NVIDIA GeForce GTX 1050',8,false,'BUSY', now() - interval '3 minutes')
       returning id`,
      [tag],
    );
    const workerId = w.rows[0].id as string;
    const j = await client.query(
      `insert into jobs (display_id, repo, project, commit_sha, manifest_json, manifest_hash, kind, trust_profile,
         image, image_digest, owner_discord_user_id, guild_id, state, state_machine, priority,
         resources, vram_gb_required, needs_bf16, origin, expires_at)
       values ($1,'cervanteslabs/gpu-smoke','vitest-project','main','{}','h','smoke','TRUSTED_SMOKE',
         'pytorch/pytorch:2.7.1-cuda12.6-cudnn9-runtime','sha256:2b59b1b91885677814f78be1f8df48a25d5dc952eb6580eaecfefca510f9afd3',
         'dev-admin','dev','RUNNING','v1',1,'{"cpu":1}'::jsonb,5,false,'API',$2)
       returning id`,
      [`VITEST-LEASE-${Date.now()}`, new Date(Date.now() + 300000)],
    );
    const jobId = j.rows[0].id as string;
    const attemptId = crypto.randomUUID();
    await client.query(
      `insert into job_attempts (job_id, attempt_id, attempt_number, generation, state, worker_id, backend, started_at, lease_expires_at)
       values ($1,$2,1,1,'OFFERED',$3,'maritornes',now(), now() - interval '60 seconds')`,
      [jobId, attemptId, workerId],
    );
    await client.query(
      `insert into resource_reservations (job_id, worker_id, active, expires_at, created_at, updated_at)
       values ($1,$2,true, now() - interval '60 seconds', now(), now())`,
      [jobId, workerId],
    );

    const res = await reconcileOnce(new Date());
    expect(res.offlineWorkers).toBeGreaterThanOrEqual(1);

    const wRow = await client.query("select state from workers where id=$1", [
      workerId,
    ]);
    expect(wRow.rows[0].state).toBe("OFFLINE");
    // Retired scheduler: historic attempt rows are never expired/uncertain by us.
    const aRow = await client.query(
      "select state from job_attempts where attempt_id=$1",
      [attemptId],
    );
    expect(aRow.rows[0].state).toBe("OFFERED");
    const jRow = await client.query("select state from jobs where id=$1", [
      jobId,
    ]);
    expect(jRow.rows[0].state).toBe("RUNNING");
    const reservation = await client.query(
      "select active from resource_reservations where job_id=$1 and worker_id=$2",
      [jobId, workerId],
    );
    expect(reservation.rows[0].active).toBe(false);

    await client.query("delete from resource_reservations where worker_id=$1", [
      workerId,
    ]);
    await client.query("delete from job_attempts where worker_id=$1", [
      workerId,
    ]);
    await client.query("delete from job_events where job_id=$1", [jobId]);
    await client.query("delete from jobs where id=$1", [jobId]);
    await client.query("delete from workers where id=$1", [workerId]);
  });
});
