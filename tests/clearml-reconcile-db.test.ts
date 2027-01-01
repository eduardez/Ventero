/**
 * File: tests/clearml-reconcile-db.test.ts
 * Purpose: DB proof for ClearML task polling — fast completion in one pass,
 *          idempotent/restart-safe repeats, cancellation via CANCELLING, and
 *          observed (never scheduled) worker/GPU evidence. Uses a local stub
 *          ClearML HTTP server; no external network. Skips without Postgres.
 * Backlinks: src/lib/server/scheduler/runtime.ts
 * Last: 2027-01-01
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { Client } from "pg";
import { reconcileClearMlTasks } from "$lib/server/scheduler/runtime";

const url =
  process.env.DATABASE_URL ||
  "postgresql://ventero:ventero@localhost:5432/ventero";
let client: Client | null = null;
let ready = false;
let server: Server | null = null;
let remoteStatus = "completed";
let remoteWorker: string | null = null;
let remoteQueue: string | null = "trusted-queue";
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  client = new Client({ connectionString: url, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    ready = true;
  } catch {
    ready = false;
  }
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const endpoint = (req.url ?? "").replace(/^\/+/, "");
      res.setHeader("Content-Type", "application/json");
      if (endpoint === "auth.login") {
        res.end(JSON.stringify({ token: "stub-token" }));
        return;
      }
      if (endpoint === "tasks.get_by_id") {
        const body = JSON.parse(
          Buffer.concat(chunks).toString("utf8") || "{}",
        ) as { task?: string };
        if (!body.task?.startsWith("stub-task-")) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: "not found" }));
          return;
        }
        res.end(
          JSON.stringify({
            task: {
              id: body.task,
              name: "stub",
              status: remoteStatus,
              worker: remoteWorker,
              queue: remoteQueue,
            },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "unknown endpoint" }));
    });
  });
  const listening = Promise.withResolvers<void>();
  server!.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  const addr = server!.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  for (const key of [
    "CLEARML_API_HOST",
    "CLEARML_API_ACCESS_KEY",
    "CLEARML_API_SECRET_KEY",
  ]) {
    savedEnv[key] = process.env[key];
  }
  process.env.CLEARML_API_HOST = `http://127.0.0.1:${port}`;
  process.env.CLEARML_API_ACCESS_KEY = "stub-access";
  process.env.CLEARML_API_SECRET_KEY = "stub-secret";
});

afterAll(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (server) {
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
  if (client) await client.end().catch(() => {});
});

async function insertJob(
  state: string,
  attemptState: string,
  taskStatus: string,
): Promise<{ jobId: string; taskId: string; workerId: string | null }> {
  const tag = `vitest-clearml-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const worker = await client!.query(
    `insert into workers (name, discord_role_id, capability, trust_profile, queue, israfel,
       gpu_type, gpu_memory_gb, supports_bf16, state)
     values ($1,'sim','{}','TRUSTED_SMOKE','vitest-queue',true,'NVIDIA GeForce GTX 1050',8,false,'AVAILABLE')
     returning id`,
    [`${tag}-worker`],
  );
  const workerId = worker.rows[0].id as string;
  await client!.query(
    `update workers set clearml_id=$1, policy=$2::jsonb where id=$3`,
    [
      `${tag}-remote-worker`,
      JSON.stringify({
        accelerators: [
          {
            uuid: "GPU-12345678-abcd",
            model: "NVIDIA GeForce GTX 1050",
            vram_mb: 4096,
          },
        ],
      }),
      workerId,
    ],
  );
  const job = await client!.query(
    `insert into jobs (display_id, repo, project, commit_sha, manifest_json, manifest_hash, kind, trust_profile,
       image, image_digest, owner_discord_user_id, guild_id, state, state_machine, priority,
       resources, vram_gb_required, needs_bf16, origin, expires_at)
     values ($1,'repo','vitest-project','main','{}','h','smoke','TRUSTED_SMOKE',
       'pytorch/pytorch:2.7.1-cuda12.6-cudnn9-runtime','sha256:2b59b1b91885677814f78be1f8df48a25d5dc952eb6580eaecfefca510f9afd3',
       'dev-admin','dev',$2,'v1',1,'{"cpu":1}'::jsonb,4,false,'API',now()+interval '5 minutes')
     returning id`,
    [`VITEST-CLEARML-${Date.now()}`, state],
  );
  const jobId = job.rows[0].id as string;
  const taskId = `stub-task-${tag}`;
  const attemptId = `att-${taskId}`;
  await client!.query(
    `insert into job_attempts (job_id, attempt_id, attempt_number, state, backend, external_id, worker_id)
     values ($1,$2,1,$3,'clearml',$4,$5)`,
    [jobId, attemptId, attemptState, taskId, workerId],
  );
  await client!.query(
    `insert into clearml_sync (clearml_task_id, job_id, clearml_status, job_attempt_id, worker_id)
     values ($1,$2,$3,$4,null)`,
    [taskId, jobId, taskStatus, attemptId],
  );
  return { jobId, taskId, workerId };
}

async function cleanup(jobId: string, workerId: string | null): Promise<void> {
  await client!.query("delete from clearml_sync where job_id=$1", [jobId]);
  await client!.query("delete from job_events where job_id=$1", [jobId]);
  await client!.query("delete from audit_events where job_id=$1", [jobId]);
  await client!.query("delete from job_attempts where job_id=$1", [jobId]);
  await client!.query("delete from jobs where id=$1", [jobId]);
  if (workerId)
    await client!.query("delete from workers where id=$1", [workerId]);
}

describe("ClearML task polling", () => {
  it("handles fast completion in one poll and is idempotent across restarts", async () => {
    if (!ready || !client) return;
    const { jobId, taskId, workerId } = await insertJob(
      "QUEUED",
      "QUEUED",
      "queued",
    );
    try {
      remoteStatus = "completed";
      remoteWorker = null;
      remoteQueue = "trusted-queue";
      await reconcileClearMlTasks();

      const job = await client.query("select state from jobs where id=$1", [
        jobId,
      ]);
      expect(job.rows[0].state).toBe("COMPLETED");
      const attempt = await client.query(
        "select state, outcome from job_attempts where job_id=$1",
        [jobId],
      );
      expect(attempt.rows[0]).toEqual({
        state: "FINISHED",
        outcome: "FINISHED",
      });
      const sync = await client.query(
        "select clearml_status from clearml_sync where job_id=$1",
        [jobId],
      );
      expect(sync.rows[0].clearml_status).toBe("terminal");
      const transitions = await client.query(
        `select count(*)::int as n from job_events where job_id=$1 and event_type='job.clearml_sync'`,
        [jobId],
      );
      expect(transitions.rows[0].n).toBe(3);
      const observed = await client.query(
        `select detail from job_events where job_id=$1 and event_type='job.clearml_observed'`,
        [jobId],
      );
      expect(observed.rowCount).toBe(1);
      expect(observed.rows[0].detail).toMatchObject({
        task_id: taskId,
        worker: null,
        queue: "trusted-queue",
      });

      // Repeat pass and simulated restart: no new transitions/events.
      const eventsBefore = await client.query(
        "select count(*)::int as n from job_events where job_id=$1",
        [jobId],
      );
      await reconcileClearMlTasks();
      const eventsAfter = await client.query(
        "select count(*)::int as n from job_events where job_id=$1",
        [jobId],
      );
      expect(eventsAfter.rows[0].n).toBe(eventsBefore.rows[0].n);
      const syncAfter = await client.query(
        "select clearml_task_id, clearml_status from clearml_sync where job_id=$1",
        [jobId],
      );
      expect(syncAfter.rows[0]).toEqual({
        clearml_task_id: taskId,
        clearml_status: "terminal",
      });
    } finally {
      await cleanup(jobId, workerId);
    }
  });

  it("resumes an interrupted poll from STARTING and observes worker/GPU evidence without scheduling", async () => {
    if (!ready || !client) return;
    const { jobId, workerId } = await insertJob("STARTING", "QUEUED", "queued");
    try {
      const workerName = await client
        .query("select name, clearml_id from workers where id=$1", [workerId])
        .then((r) => `${r.rows[0].name}`);
      remoteStatus = "completed";
      remoteWorker = workerName;
      remoteQueue = "trusted-queue";
      await reconcileClearMlTasks();

      const job = await client.query(
        "select state, assigned_worker_id from jobs where id=$1",
        [jobId],
      );
      expect(job.rows[0].state).toBe("COMPLETED");
      expect(job.rows[0].assigned_worker_id).toBeNull();
      const events = await client.query(
        `select detail from job_events where job_id=$1 and event_type='job.clearml_observed'`,
        [jobId],
      );
      expect(events.rowCount).toBe(1);
      expect(events.rows[0].detail).toMatchObject({
        worker: workerName,
        queue: "trusted-queue",
        gpu_uuids: ["GPU-12345678-abcd"],
        gpu_names: ["NVIDIA GeForce GTX 1050"],
      });
      // Repeat: evidence is appended once, not per poll.
      await reconcileClearMlTasks();
      const again = await client.query(
        `select count(*)::int as n from job_events where job_id=$1 and event_type='job.clearml_observed'`,
        [jobId],
      );
      expect(again.rows[0].n).toBe(1);
      const worker = await client.query(
        "select state from workers where id=$1",
        [workerId],
      );
      expect(worker.rows[0].state).toBe("AVAILABLE");
    } finally {
      await cleanup(jobId, workerId);
    }
  });

  it("completes cancellation from CANCELLING once, repeated polls add no duplicates", async () => {
    if (!ready || !client) return;
    const { jobId, workerId } = await insertJob(
      "CANCELLING",
      "RUNNING",
      "in_progress",
    );
    try {
      remoteStatus = "stopped";
      remoteWorker = null;
      remoteQueue = "trusted-queue";
      await reconcileClearMlTasks();
      const job = await client.query("select state from jobs where id=$1", [
        jobId,
      ]);
      expect(job.rows[0].state).toBe("CANCELLED");
      const attempt = await client.query(
        "select state, outcome from job_attempts where job_id=$1",
        [jobId],
      );
      expect(attempt.rows[0]).toEqual({
        state: "FINISHED",
        outcome: "CANCELLED",
      });
      const eventsBefore = await client.query(
        "select count(*)::int as n from job_events where job_id=$1",
        [jobId],
      );
      await reconcileClearMlTasks();
      const eventsAfter = await client.query(
        "select count(*)::int as n from job_events where job_id=$1",
        [jobId],
      );
      expect(eventsAfter.rows[0].n).toBe(eventsBefore.rows[0].n);
    } finally {
      await cleanup(jobId, workerId);
    }
  });
});
