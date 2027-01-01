/**
 * File: tests/runs-recovery-db.test.ts
 * Purpose: Deterministic DB recovery regressions after lab run V-1179: held
 *          dispatch crash with an already-completed ClearML task, idempotent
 *          terminal release, outage safety, ambiguous rerun refusal and orphan
 *          active-run repair without blind re-enqueue. Skips without Postgres.
 * Backlinks: src/lib/server/runs/service.ts, src/lib/server/runs/worker.ts
 * Last: 2027-01-01
 */
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { db } from '$lib/server/db';
import { holdAmbiguousDispatch, reconcileAmbiguousDispatchIntents, submitRun } from '$lib/server/runs/service';
import { runLoopOnce, resumeAmbiguousIntent } from '$lib/server/runs/worker';

let server: Server | null = null;
let remoteTasks: Array<{ id: string; name: string; status: string; tags: string[]; queue?: string }> = [];
let outage = false;
let listCalls = 0;
const savedEnv: Record<string, string | undefined> = {};
const tag = `vitest-recovery-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk as Buffer));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (outage) {
        res.statusCode = 503;
        res.end(JSON.stringify({ error: 'unavailable' }));
        return;
      }
      const endpoint = (req.url ?? '').replace(/^\/+/, '');
      if (endpoint === 'auth.login') return res.end(JSON.stringify({ token: 'stub' }));
      if (endpoint === 'tasks.get_all') {
        listCalls += 1;
        return res.end(JSON.stringify({ tasks: remoteTasks }));
      }
      if (endpoint === 'tasks.get_by_id') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { task?: string };
        const task = remoteTasks.find((item) => item.id === body.task);
        if (!task) {
          res.statusCode = 404;
          return res.end(JSON.stringify({ error: 'not found' }));
        }
        return res.end(JSON.stringify({ task }));
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'unknown endpoint' }));
    });
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  for (const key of ['CLEARML_API_HOST', 'CLEARML_API_ACCESS_KEY', 'CLEARML_API_SECRET_KEY', 'CLEARML_PROJECT']) {
    savedEnv[key] = process.env[key];
  }
  process.env.CLEARML_API_HOST = `http://127.0.0.1:${port}`;
  process.env.CLEARML_API_ACCESS_KEY = 'stub-access';
  process.env.CLEARML_API_SECRET_KEY = 'stub-secret';
  process.env.CLEARML_PROJECT = 'cervantes-compute';
});

afterAll(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await cleanup();
  if (server) {
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
});

async function ready(): Promise<boolean> {
  try {
    await db.$client.query('select 1');
    return true;
  } catch {
    return false;
  }
}

async function seedRun(overrides: { jobId?: string | null; terminal?: boolean; admission?: string; dispatch?: string; execution?: string; active?: string | null; project?: string } = {}) {
  const id = randomUUID();
  const display = `V-REC-${id.slice(0, 8)}`;
  const now = new Date();
  await db.$client.query(
    `insert into runs (id, display_id, project, guild_id, channel_id, requester_id, interaction_id,
       job_id, execution_mode, admission_state, execution_state, dispatch_state,
       repository_id, repo, pr_number, head_sha, base_sha, pr_url,
       profile_name, profile_version, profile_digest, thread_name, active_key,
       attempt_marker, terminal_at, created_at, updated_at)
     values ($1,$2,$3,'g','c','u',$2,$4,'clearml',$5,$6,$7,'101','example/recovery',12,
       $8,$8,'https://github.com/example/recovery/pull/12','smoke','1.0.0',$9,$2,$10,
       $11,$12,$13,$13)`,
    [
      id,
      display,
      overrides.project ?? tag,
      overrides.jobId ?? null,
      overrides.admission ?? 'WAITING_REVIEW',
      overrides.execution ?? 'PENDING',
      overrides.dispatch ?? 'ambiguous',
      'c'.repeat(40),
      'd'.repeat(64),
      overrides.active === undefined ? `active-${id}` : overrides.active,
      `ventero:${id}:1`,
      overrides.terminal ? now : null,
      now,
    ],
  );
  return { id, display, marker: `ventero:${id}:1` };
}

async function seedJob(state: string): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await db.$client.query(
    `insert into jobs (id, display_id, repo, project, commit_sha, manifest_json, manifest_hash, kind,
       trust_profile, image, image_digest, owner_discord_user_id, guild_id, state, state_machine,
       priority, origin, environment, expires_at, created_at, updated_at)
     values ($1,$2,'example/recovery',$3,$4,'{}','hash','smoke','TRUSTED_SMOKE','image','sha256:x',
       'u','g',$5,'v1',1,'DISCORD_RUN','development',$6,$6,$6)`,
    [id, `J-REC-${id.slice(0, 8)}`, tag, 'c'.repeat(40), state, now],
  );
  return id;
}

async function seedIntent(runId: string, marker: string, state: string, createdAt = new Date()) {
  const id = randomUUID();
  await db.$client.query(
    `insert into run_dispatch_intents (id, run_id, attempt_marker, state, created_at, updated_at)
     values ($1,$2,$3,$4,$5,$5)`,
    [id, runId, marker, state, createdAt],
  );
  return id;
}

async function cleanup() {
  await db.$client.query("delete from config_revisions where applied_by=$1", [tag]);
  await db.$client.query(
    "delete from run_artifacts where profile_name=$1",
    [`recovery-${tag}`],
  );
  const { rows } = await db.$client.query('select id, job_id from runs where project=$1 or project=$2', [tag, `project-${tag}`]);
  for (const row of rows) {
    await db.$client.query('delete from run_deliveries where run_id=$1', [row.id]);
    await db.$client.query('delete from run_events where run_id=$1', [row.id]);
    await db.$client.query('delete from run_dispatch_intents where run_id=$1', [row.id]);
  }
  await db.$client.query('delete from runs where project=$1 or project=$2', [tag, `project-${tag}`]);
  for (const row of rows) {
    if (!row.job_id) continue;
    await db.$client.query('delete from clearml_sync where job_id=$1', [row.job_id]);
    await db.$client.query('delete from job_events where job_id=$1', [row.job_id]);
    await db.$client.query('delete from audit_events where job_id=$1', [row.job_id]);
    await db.$client.query('delete from job_attempts where job_id=$1', [row.job_id]);
    await db.$client.query('delete from jobs where id=$1', [row.job_id]);
  }
  // Jobs seeded independently are scoped by project.
  const orphanJobs = await db.$client.query('select id from jobs where project=$1 or project=$2', [tag, `project-${tag}`]);
  for (const row of orphanJobs.rows) {
    await db.$client.query('delete from job_events where job_id=$1', [row.id]);
    await db.$client.query('delete from audit_events where job_id=$1', [row.id]);
    await db.$client.query('delete from jobs where id=$1', [row.id]);
  }
}

it('recovers a completed remote task after claim crash in one pass without re-enqueueing', async (ctx) => {
  if (!(await ready())) return ctx.skip();
  remoteTasks = [];
  outage = false;
  const jobId = await seedJob('APPROVED');
  const run = await seedRun({ jobId, active: `active-${randomUUID()}`, dispatch: 'none', admission: 'ADMITTED' });
  const intentId = await seedIntent(run.id, run.marker, 'CREATED');
  remoteTasks = [{ id: `task-${run.id}`, name: 'stub', status: 'completed', tags: [`ventero_marker:${run.marker}`] }];
  const before = listCalls;
  try {
    const result = await reconcileAmbiguousDispatchIntents();
    expect(result.bound).toBe(1);
    expect(listCalls).toBe(before + 1);
    expect(remoteTasks).toHaveLength(1);
    const intent = await db.$client.query('select state, clearml_task_id from run_dispatch_intents where id=$1', [intentId]);
    expect(intent.rows[0]).toEqual({ state: 'ENQUEUED', clearml_task_id: `task-${run.id}` });
    const saved = await db.$client.query('select execution_state, dispatch_state, task_id, active_key, terminal_at from runs where id=$1', [run.id]);
    expect(saved.rows[0].execution_state).toBe('COMPLETED');
    expect(saved.rows[0].task_id).toBe(`task-${run.id}`);
    expect(saved.rows[0].active_key).toBeNull();
    expect(saved.rows[0].terminal_at).toBeTruthy();
    const job = await db.$client.query('select state from jobs where id=$1', [jobId]);
    expect(job.rows[0].state).toBe('COMPLETED');
    const events = await db.$client.query("select count(*)::int as n from run_events where run_id=$1 and kind='run.completed'", [run.id]);
    expect(events.rows[0].n).toBe(1);
    // Repeat pass: terminal run is not re-bound or re-evented.
    const repeat = await reconcileAmbiguousDispatchIntents();
    expect(repeat.bound).toBe(0);
    const eventsAfter = await db.$client.query("select count(*)::int as n from run_events where run_id=$1 and kind='run.completed'", [run.id]);
    expect(eventsAfter.rows[0].n).toBe(1);
  } finally {
    await cleanup();
  }
});

it('terminal release appends terminal event/outbox once, clears active_key and is idempotent', async (ctx) => {
  if (!(await ready())) return ctx.skip();
  const jobId = await seedJob('APPROVED');
  const run = await seedRun({ jobId });
  const intentId = await seedIntent(run.id, run.marker, 'AMBIGUOUS');
  await holdAmbiguousDispatch({ runId: run.id, jobId, marker: run.marker, reason: 'lab ambiguity' });
  try {
    const first = await resumeAmbiguousIntent(intentId, 'operator-1');
    expect(first).toBe(run.id);
    const saved = await db.$client.query('select execution_state, active_key, terminal_at, dispatch_state from runs where id=$1', [run.id]);
    expect(saved.rows[0].execution_state).toBe('FAILED');
    expect(saved.rows[0].active_key).toBeNull();
    expect(saved.rows[0].terminal_at).toBeTruthy();
    const job = await db.$client.query('select state from jobs where id=$1', [jobId]);
    expect(job.rows[0].state).toBe('BLOCKED');
    const events = await db.$client.query("select count(*)::int as n from run_events where run_id=$1 and kind='run.failed'", [run.id]);
    expect(events.rows[0].n).toBe(1);
    const deliveries = await db.$client.query("select count(*)::int as n from run_deliveries where run_id=$1 and kind='terminal'", [run.id]);
    expect(deliveries.rows[0].n).toBe(3);
    // Repeat release is a no-op with no second terminal event.
    await resumeAmbiguousIntent(intentId, 'operator-1');
    const eventsAfter = await db.$client.query("select count(*)::int as n from run_events where run_id=$1 and kind='run.failed'", [run.id]);
    expect(eventsAfter.rows[0].n).toBe(1);
    const deliveriesAfter = await db.$client.query("select count(*)::int as n from run_deliveries where run_id=$1 and kind='terminal'", [run.id]);
    expect(deliveriesAfter.rows[0].n).toBe(3);
  } finally {
    await cleanup();
  }
});

it('never converts a ClearML outage into success or a second enqueue', async (ctx) => {
  if (!(await ready())) return ctx.skip();
  remoteTasks = [];
  outage = true;
  const jobId = await seedJob('APPROVED');
  const run = await seedRun({ jobId });
  const intentId = await seedIntent(run.id, run.marker, 'CREATED');
  try {
    const result = await reconcileAmbiguousDispatchIntents();
    expect(result.held).toBeGreaterThanOrEqual(1);
    expect(result.bound).toBe(0);
    const intent = await db.$client.query('select state from run_dispatch_intents where id=$1', [intentId]);
    expect(intent.rows[0].state).toBe('CREATED');
    const saved = await db.$client.query('select execution_state, terminal_at, active_key from runs where id=$1', [run.id]);
    expect(saved.rows[0].execution_state).not.toBe('COMPLETED');
    expect(saved.rows[0].terminal_at).toBeNull();
    expect(saved.rows[0].active_key).toBeTruthy();
    expect(remoteTasks).toHaveLength(0);
  } finally {
    outage = false;
    await cleanup();
  }
});


it('blocks rerun of an ambiguous nonterminal prior run without dispatching', async (ctx) => {
  if (!(await ready())) return ctx.skip();
  const run = await seedRun({ jobId: null, admission: 'WAITING_REVIEW', project: `project-${tag}` });
  const profile = `recovery-${tag}`;
  await db.$client.query(
    `insert into config_revisions (config_key, value, version, applied_by)
     values ('runs.profiles', $1::jsonb, $2, 'vitest'), ('runs.projects', $3::jsonb, $2, 'vitest')`,
    [
      JSON.stringify({
        profiles: [{
          name: profile,
          version: '1.0.0',
          repositoryId: '101',
          githubInstallationId: '55',
          image: 'ghcr.io/example/recovery:1',
          imageDigest: `sha256:${'1'.repeat(64)}`,
          codeRevision: 'c'.repeat(40),
          entrypoint: 'eval.py',
          dataset: 'synthetic-grid',
          evaluationContract: 'v1',
          resources: { cpu: 2, ram_gb: 4, gpu: 1 },
          maxRuntimeMinutes: 5,
          gpuClass: 'smoke',
          clearMlQueue: 'gpu-israfel',
          executionMode: 'simulation',
          primaryMetric: 'smoke_ok',
          metricComparable: false,
          discordLinkApproved: true,
        }],
      }),
      tag,
      JSON.stringify({
        projects: [{
          id: 'recovery-project',
          guildId: '223456789012345678',
          channelId: '523456789012345678',
          project: `project-${tag}`,
          repo: 'example/recovery',
          repositoryId: '101',
          githubInstallationId: '55',
          approvedProfile: profile,
          approvedProfileVersion: '1.0.0',
          budgetMinutes: 5,
          executionMode: 'simulation',
          allowedRoles: ['researcher', 'admin'],
          maxActiveRuns: 2,
        }],
      }),
    ],
  );
  await db.$client.query(
    `insert into run_artifacts (profile_name, profile_version, repository_id, commit_sha,
       image_digest, code_revision, provenance, approved_by, approved_at)
     values ($1,'1.0.0','101',$2,$3,$2,$4::jsonb,'vitest',now())`,
    [
      profile,
      'c'.repeat(40),
      `sha256:${'1'.repeat(64)}`,
      JSON.stringify({
        build_commit_sha: 'c'.repeat(40),
        image_digest: `sha256:${'1'.repeat(64)}`,
        entrypoint: 'eval.py',
        builder: 'vitest',
      }),
    ],
  );
  const saved = { ...process.env };
  Object.assign(process.env, {
    APP_ENV: 'development',
    VENTERO_EXECUTION_MODE: 'simulation',
    DISCORD_INTERACTIONS_ENABLED: 'true',
    DISCORD_PUBLIC_KEY: 'aa'.repeat(32),
    DISCORD_BOT_TOKEN: 'bot-token-placeholder',
    DISCORD_CLIENT_ID: '123456789012345678',
    DISCORD_GUILD_ID: '223456789012345678',
    DISCORD_ALLOWED_CHANNEL_IDS: '523456789012345678',
    DISCORD_ROLE_ADMIN: '323456789012345678',
    DISCORD_ROLE_RESEARCHER: '423456789012345678',
    DISCORD_SUBMISSIONS_ENABLED: 'true',
  });
  try {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/members/')) return Response.json({ roles: ['423456789012345678'] });
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;
    const outcome = await submitRun({
      actor: { userId: 'u', roles: ['researcher'], guildId: '223456789012345678', channelId: '523456789012345678' },
      prNumber: 12,
      repo: 'example/recovery',
      interactionId: `rerun-${run.id}`,
      priorRunDisplayId: run.display,
      rerun: true,
      prFixture: {
        number: 12,
        state: 'open',
        draft: false,
        html_url: 'https://github.com/example/recovery/pull/12',
        base: { sha: 'b'.repeat(40), repo: { id: '101', full_name: 'example/recovery' } },
        head: { sha: 'c'.repeat(40), repo: { id: '101' } },
      },
      deps: { fetchImpl },
    });
    expect(outcome.kind, outcome.message).toBe('blocked');
    expect(outcome.message).toContain('not terminal');
    const jobs = await db.$client.query('select count(*)::int as n from jobs where project=$1', [`project-${tag}`]);
    expect(jobs.rows[0].n).toBe(0);
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
    await cleanup();
  }
});

it('repairs stale orphan active runs via finalizeRun without fabricating jobs', async (ctx) => {
  if (!(await ready())) return ctx.skip();
  const old = new Date(Date.now() - 5 * 60_000);
  const run = await seedRun({ jobId: null, admission: 'ADMITTED', execution: 'PENDING', dispatch: 'none', active: `active-${randomUUID()}` });
  await db.$client.query('update runs set created_at=$2 where id=$1', [run.id, old]);
  try {
    await runLoopOnce({ limit: 0 });
    const saved = await db.$client.query('select execution_state, active_key, terminal_at, job_id from runs where id=$1', [run.id]);
    expect(saved.rows[0].execution_state).toBe('FAILED');
    expect(saved.rows[0].active_key).toBeNull();
    expect(saved.rows[0].terminal_at).toBeTruthy();
    expect(saved.rows[0].job_id).toBeNull();
    const jobs = await db.$client.query('select count(*)::int as n from jobs where project=$1', [tag]);
    expect(jobs.rows[0].n).toBe(0);
  } finally {
    await cleanup();
  }
});

it('holds stale unconfirmed intents once and counts only newly held', async (ctx) => {
  if (!(await ready())) return ctx.skip();
  const jobId = await seedJob('APPROVED');
  const run = await seedRun({ jobId, dispatch: 'none', admission: 'ADMITTED' });
  const old = new Date(Date.now() - 10 * 60_000);
  const intentId = await seedIntent(run.id, run.marker, 'CREATED', old);
  try {
    const first = await runLoopOnce({ limit: 0 });
    expect(first.intentsHeld).toBeGreaterThanOrEqual(1);
    const saved = await db.$client.query('select dispatch_state, attempt_marker from runs where id=$1', [run.id]);
    expect(saved.rows[0].dispatch_state).toBe('ambiguous');
    const events = await db.$client.query("select count(*)::int as n from run_events where run_id=$1 and kind='run.dispatch_ambiguous'", [run.id]);
    expect(events.rows[0].n).toBe(1);
    await db.$client.query("update run_dispatch_intents set state='AMBIGUOUS' where id=$1", [intentId]);
    const repeat = await runLoopOnce({ limit: 0 });
    expect(repeat.intentsHeld).toBe(0);
    const eventsAfter = await db.$client.query("select count(*)::int as n from run_events where run_id=$1 and kind='run.dispatch_ambiguous'", [run.id]);
    expect(eventsAfter.rows[0].n).toBe(1);
  } finally {
    await cleanup();
  }
});
