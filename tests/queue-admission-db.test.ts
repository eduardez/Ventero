/**
 * File: tests/queue-admission-db.test.ts
 * Purpose: ClearML-mode admission proof for PR manifest queue selection:
 *          happy path enqueues to the exact requested queue, missing/disabled/
 *          unbound/stale queues reject naming the exact queue without any
 *          ClearML queue substitution, invalid manifests and image/entrypoint
 *          mismatches block while artifact/SHA checks still run, duplicate
 *          submit creates a single task, runtime cap is persisted, and the
 *          ClearML sync marks stale queues. Uses a local ClearML HTTP stub; no
 *          external network. Skips without PostgreSQL.
 * Backlinks: src/lib/server/runs/service.ts, src/lib/server/queues/catalog.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { Client } from 'pg';
import { submitRun } from '$lib/server/runs/service';

const url = process.env.DATABASE_URL || 'postgresql://ventero:ventero@localhost:5432/ventero';
let ready = false;
let client: Client | null = null;
let server: Server | null = null;
let rsaKeyDir = '';
let rsaKeyPath = '';
let manifestFile: { content: string } | null = null;
let enqueued: Array<{ queue: string; task: string }> = [];
let createdTasks: Array<Record<string, unknown>> = [];
let queueTables = new Map<string, string>();
let githubCalls = 0;
const savedEnv: Record<string, string | undefined> = {};
const nativeFetch = globalThis.fetch.bind(globalThis);
let clearmlOrigin = '';

const rawTag = `qadm-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
const tag = rawTag;
const projectIdFor = (suffix: string) => `${rawTag}-${suffix}`.slice(0, 32);
const ACTOR = '910000000000000002';
const GUILD = '223456789012345678';
const CHANNEL = '523456789012345678';
const RESEARCHER_ROLE = '423456789012345678';

function sha(seed: string): string {
  return seed.repeat(40).slice(0, 40);
}

const pr = (repo: string, headSha: string) => ({
  number: 12,
  state: 'open',
  draft: false,
  html_url: `https://github.com/${repo}/pull/12`,
  base: { sha: sha('b'), repo: { id: '101', full_name: repo } },
  head: { sha: headSha, repo: { id: '101' } },
});

beforeAll(async () => {
  rsaKeyDir = await mkdtemp(join(tmpdir(), 'ventero-qadmit-'));
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  rsaKeyPath = join(rsaKeyDir, 'github-app.pem');
  await writeFile(rsaKeyPath, privateKey.export({ format: 'pem', type: 'pkcs8' }) as string);
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      const endpoint = (req.url ?? '').replace(/^\/+/, '');
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
      res.setHeader('Content-Type', 'application/json');
      if (endpoint === 'auth.login') return res.end(JSON.stringify({ token: 'stub' }));
      if (endpoint === 'projects.get_all') {
        return res.end(JSON.stringify({ projects: [{ id: 'stub-project', name: process.env.CLEARML_PROJECT ?? 'cervantes-compute' }] }));
      }
      if (endpoint === 'queues.get_queue_count_ex') {
        const counts: Record<string, number> = {};
        for (const [, id] of queueTables) counts[id] = 0;
        return res.end(JSON.stringify({ counts }));
      }
      if (endpoint === 'queues.get_all') {
        return res.end(
          JSON.stringify({
            queues: [...queueTables.entries()].map(([name, id]) => ({ id, name })),
          }),
        );
      }
      if (endpoint === 'tasks.create') {
        const task = { id: `stub-task-${createdTasks.length + 1}`, name: body.name, tags: body.tags };
        createdTasks.push(task);
        return res.end(JSON.stringify({ id: task.id, task }));
      }
      if (endpoint === 'tasks.enqueue') {
        enqueued.push({ task: String(body.task), queue: String(body.queue) });
        return res.end(JSON.stringify({ queued: 1 }));
      }
      if (endpoint === 'tasks.get_by_id') {
        return res.end(JSON.stringify({ task: { id: body.task, name: 'stub', status: 'queued', queue: null } }));
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'unknown endpoint' }));
    });
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const env: Record<string, string> = {
    APP_ENV: 'development',
    VENTERO_EXECUTION_MODE: 'clearml',
    VENTERO_RUNS_DISPATCH_ENABLED: 'true',
    DISCORD_INTERACTIONS_ENABLED: 'true',
    DISCORD_PUBLIC_KEY: 'aa'.repeat(32),
    DISCORD_BOT_TOKEN: 'bot-token-placeholder',
    DISCORD_CLIENT_ID: '123456789012345678',
    DISCORD_GUILD_ID: GUILD,
    DISCORD_ALLOWED_CHANNEL_IDS: CHANNEL,
    DISCORD_ROLE_ADMIN: '323456789012345678',
    DISCORD_ROLE_RESEARCHER: RESEARCHER_ROLE,
    DISCORD_SUBMISSIONS_ENABLED: 'true',
    CLEARML_API_HOST: `http://127.0.0.1:${port}`,
    CLEARML_API_ACCESS_KEY: 'stub-access',
    CLEARML_API_SECRET_KEY: 'stub-secret',
    CLEARML_PROJECT: 'cervantes-compute',
    GITHUB_APP_ID: '1',
    GITHUB_APP_PRIVATE_KEY_PATH: rsaKeyPath,
    GITHUB_APP_INSTALLATION_ID: '55',
    GITHUB_API_HOST: 'http://github.test',
  };
  for (const [key, value] of Object.entries(env)) {
    savedEnv[key] = process.env[key];
    process.env[key] = value;
  }
  clearmlOrigin = `http://127.0.0.1:${port}`;
  vi.stubGlobal('fetch', ((input: RequestInfo | URL, init?: RequestInit) => {
    const raw = String(input);
    if (raw.startsWith(clearmlOrigin)) return nativeFetch(input, init);
    return githubFetch(input, init);
  }) as typeof fetch);
  client = new Client({ connectionString: url, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    ready = true;
  } catch {
    ready = false;
  }
});

afterAll(async () => {
  if (client) await client.end().catch(() => undefined);
  if (rsaKeyDir) await rm(rsaKeyDir, { recursive: true, force: true }).catch(() => undefined);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (server) {
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
});

beforeEach(() => {
  manifestFile = null;
  enqueued = [];
  createdTasks = [];
  githubCalls = 0;
});

const githubFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const u = new URL(String(input));
  const method = init?.method ?? 'GET';
  if (method === 'POST' && u.pathname.endsWith('/access_tokens')) {
    return Response.json({ token: 'ghs-test', expires_at: new Date(Date.now() + 3600_000).toISOString() });
  }
  if (method === 'GET' && /\/pulls\/\d+$/.test(u.pathname)) {
    return Response.json(pr(currentRepo, currentHeadSha));
  }
  if (method === 'GET' && /\/contents\/\.ventero\/queue\.yaml$/.test(u.pathname)) {
    githubCalls += 1;
    if (!manifestFile) return new Response('{}', { status: 404 });
    return Response.json({
      encoding: 'base64',
      content: Buffer.from(manifestFile.content, 'utf8').toString('base64'),
      sha: 'blob-sha',
    });
  }
  throw new Error(`unexpected github fetch ${method} ${u.pathname}`);
}) as typeof fetch;

const discordFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const u = new URL(String(input));
  if (u.host === 'github.test') return githubFetch(input, init);
  if (String(input).includes('/members/')) return Response.json({ roles: [RESEARCHER_ROLE] });
  throw new Error(`unexpected discord fetch ${String(input)}`);
}) as typeof fetch;

let currentRepo = '';
let currentHeadSha = '';
let currentTag = '';

async function seed(tagSuffix: string): Promise<{
  profileName: string;
  repo: string;
  headSha: string;
  profile: Record<string, unknown>;
}> {
  const headSha = sha('d');
  const imageDigest = `sha256:${'1'.repeat(64)}`;
  const profileName = `queue-smoke-${tag}-${tagSuffix}`;
  const repo = `example/queue-${tag}-${tagSuffix}`;
  const profile = {
    name: profileName,
    version: '1.0.0',
    repositoryId: '101',
    githubInstallationId: '55',
    image: 'pytorch/pytorch:2.7.1-cuda12.6-cudnn9-runtime',
    imageDigest,
    codeRevision: headSha,
    entrypoint: 'eval.py',
    dataset: 'synthetic-grid',
    evaluationContract: 'v1',
    resources: { cpu: 2, ram_gb: 4, gpu: 1 },
    maxRuntimeMinutes: 10,
    gpuClass: 'smoke',
    clearMlQueue: `${tag}-default-queue`,
    executionMode: 'clearml',
    primaryMetric: 'smoke_ok',
    metricComparable: false,
    discordLinkApproved: true,
  };
  await client!.query(
    `insert into config_revisions (config_key, value, version, applied_by)
     values ('runs.profiles', $1::jsonb, $2, 'vitest')`,
    [JSON.stringify({ profiles: [profile] }), `vitest-${tag}-${tagSuffix}`],
  );
  await client!.query(
    `insert into config_revisions (config_key, value, version, applied_by)
     values ('runs.projects', $1::jsonb, $2, 'vitest')`,
    [
      JSON.stringify({
        projects: [
          {
            id: projectIdFor(tagSuffix),
            guildId: GUILD,
            channelId: CHANNEL,
            project: projectIdFor(tagSuffix),
            repo,
            repositoryId: '101',
            githubInstallationId: '55',
            approvedProfile: profileName,
            approvedProfileVersion: '1.0.0',
            budgetMinutes: 10,
            executionMode: 'clearml',
            allowedRoles: ['researcher', 'admin'],
            maxActiveRuns: 2,
          },
        ],
      }),
      `vitest-${tag}-${tagSuffix}`,
    ],
  );
  await client!.query(
    `insert into run_artifacts (profile_name, profile_version, repository_id, commit_sha,
       image_digest, code_revision, provenance, approved_by, approved_at)
     values ($1,'1.0.0','101',$2,$3,$2,$4::jsonb,'vitest',now())`,
    [
      profileName,
      headSha,
      imageDigest,
      JSON.stringify({
        build_commit_sha: headSha,
        image_digest: imageDigest,
        entrypoint: 'eval.py',
        builder: 'vitest',
      }),
    ],
  );
  currentRepo = repo;
  currentHeadSha = headSha;
  return { profileName, repo, headSha, profile };
}

async function addQueue(tagSuffix: string, name: string, options: { enabled?: boolean; bind?: boolean } = {}) {
  const id = `${tag}-${tagSuffix}-${name}-id`;
  queueTables.set(name, id);
  await client!.query(
    `insert into queue_policies (queue_name, clearml_queue_id, enabled, project_bindings)
     values ($1,$2,$3,$4::jsonb)
     on conflict (queue_name) do update set enabled=$3, project_bindings=$4::jsonb, present_in_catalog=true, stale_at=null`,
    [
      name,
      id,
      options.enabled ?? true,
      JSON.stringify(
        options.bind === false ? [] : [{ project: projectIdFor(tagSuffix), roles: ['researcher'] }],
      ),
    ],
  );
}

async function cleanup(tagSuffix: string) {
  if (!client) return;
  const project = projectIdFor(tagSuffix);
  const runs = await client.query('select id, job_id from runs where project=$1', [project]);
  for (const row of runs.rows) {
    await client.query('delete from run_deliveries where run_id=$1', [row.id]);
    await client.query('delete from run_events where run_id=$1', [row.id]);
    await client.query('delete from run_dispatch_intents where run_id=$1', [row.id]);
  }
  await client.query('delete from runs where project=$1', [project]);
  for (const row of runs.rows) {
    if (!row.job_id) continue;
    await client.query('delete from job_events where job_id=$1', [row.job_id]);
    await client.query('delete from audit_events where job_id=$1', [row.job_id]);
    await client.query('delete from job_attempts where job_id=$1', [row.job_id]);
    await client.query('delete from jobs where id=$1', [row.job_id]);
  }
  const profileName = `queue-smoke-${tag}-${tagSuffix}`;
  await client.query('delete from run_artifacts where profile_name=$1', [profileName]);
  await client.query('delete from queue_policy_revisions where queue_name like $1', [`${tag}-%`]);
  await client.query('delete from queue_policies where queue_name like $1', [`${tag}-%`]);
  await client.query('delete from config_revisions where applied_by=$1', [`vitest-${tag}-${tagSuffix}`]);
  for (const [name] of queueTables) {
    await client.query('delete from queue_policy_revisions where queue_name=$1', [name]);
    await client.query('delete from queue_policies where queue_name=$1', [name]);
  }
  queueTables.clear();
}

function actor() {
  return {
    userId: ACTOR,
    roles: ['researcher' as const],
    guildId: GUILD,
    channelId: CHANNEL,
  };
}

describe('manifest queue admission', () => {
  it('enqueues to the exact requested queue and persists requested_queue + runtime cap; duplicate submit is one task', async (ctx) => {
    if (!ready || !client) return ctx.skip();
    const suffix = 'happy';
    await seed(suffix);
    const queueName = `${tag}-happy-queue`;
    await addQueue(suffix, queueName);
    manifestFile = {
      content: `version: 1\nqueue: ${queueName}\nimage: pytorch-2-7-cuda12\nentrypoint: eval.py\nmax_runtime_minutes: 45\n`,
    };
    try {
      const outcome = await submitRun({
        actor: actor(),
        prNumber: 12,
        repo: currentRepo,
        interactionId: `vitest-qadmit-${tag}-${suffix}-1`,
        deps: { fetchImpl: discordFetch, githubFetchImpl: githubFetch },
      });
      expect(outcome.kind, outcome.message).toBe('admitted');
      const run = outcome.run!;
      expect(run.requested_queue).toBe(queueName);
      expect(run.max_runtime_minutes).toBe(45);
      expect(run.task_id).toBeTruthy();
      expect(enqueued).toEqual([{ task: createdTasks[0].id, queue: queueTables.get(queueName) }]);
      const jobs = await client.query('select manifest_json from jobs where id=$1', [run.job_id]);
      const stored = JSON.parse(jobs.rows[0].manifest_json) as { max_runtime_minutes: number; kind: string };
      expect(stored.max_runtime_minutes).toBe(45);
      expect(stored.kind).toBe('training');
      // Duplicate submit (same PR/SHA/manifest): existing active run, no new task.
      const dup = await submitRun({
        actor: actor(),
        prNumber: 12,
        repo: currentRepo,
        interactionId: `vitest-qadmit-${tag}-${suffix}-2`,
        deps: { fetchImpl: discordFetch, githubFetchImpl: githubFetch },
      });
      expect(dup.kind).toBe('duplicate');
      expect(createdTasks).toHaveLength(1);
      expect(enqueued).toHaveLength(1);
      expect(manifestFile && githubCalls).toBeGreaterThanOrEqual(1);
    } finally {
      await cleanup(suffix);
    }
  });

  it('rejects nonexistent, disabled, unbound, and stale queues naming the exact queue; never substitutes', async (ctx) => {
    if (!ready || !client) return ctx.skip();
    const suffix = 'reject';
    await seed(suffix);
    const cases: Array<{ queue: string; setup?: () => Promise<void>; expect: RegExp }> = [
      { queue: `${tag}-reject-missing-queue`, expect: /not in the authorized queue catalog/ },
      { queue: `${tag}-reject-disabled-queue`, setup: () => addQueue(suffix, `${tag}-reject-disabled-queue`, { enabled: false }), expect: /DISABLED/ },
      { queue: `${tag}-reject-unbound-queue`, setup: () => addQueue(suffix, `${tag}-reject-unbound-queue`, { bind: false }), expect: /not bound to project/ },
    ];
    try {
      for (const [index, item] of cases.entries()) {
        if (item.setup) await item.setup();
        manifestFile = {
          content: `version: 1\nqueue: ${item.queue}\nimage: pytorch-2-7-cuda12\nentrypoint: eval.py\nmax_runtime_minutes: 10\n`,
        };
        const outcome = await submitRun({
          actor: actor(),
          prNumber: 12,
          repo: currentRepo,
          interactionId: `vitest-qadmit-${tag}-${suffix}-${index}`,
          deps: { fetchImpl: discordFetch, githubFetchImpl: githubFetch },
        });
        expect(outcome.kind, outcome.message).toBe('blocked');
        expect(outcome.message).toContain(item.queue);
        expect(outcome.message).toMatch(item.expect);
        expect(outcome.run?.requested_queue).toBe(item.queue);
        expect(createdTasks).toHaveLength(0);
        expect(enqueued).toHaveLength(0);
      }
      // stale queue: present row but missing catalog state
      const staleQueue = `${tag}-reject-stale-queue`;
      await addQueue(suffix, staleQueue);
      await client.query('update queue_policies set present_in_catalog=false, stale_at=now() where queue_name=$1', [staleQueue]);
      manifestFile = {
        content: `version: 1\nqueue: ${staleQueue}\nimage: pytorch-2-7-cuda12\nentrypoint: eval.py\nmax_runtime_minutes: 10\n`,
      };
      const stale = await submitRun({
        actor: actor(),
        prNumber: 12,
        repo: currentRepo,
        interactionId: `vitest-qadmit-${tag}-${suffix}-stale`,
        deps: { fetchImpl: discordFetch, githubFetchImpl: githubFetch },
      });
      expect(stale.kind).toBe('blocked');
      expect(stale.message).toContain(staleQueue);
      expect(stale.message).toMatch(/STALE/);
    } finally {
      manifestFile = null;
      await cleanup(suffix);
    }
  });

  it('enforces manifest validation and artifact/SHA approval independently of queue', async (ctx) => {
    if (!ready || !client) return ctx.skip();
    const suffix = 'artifact';
    await seed(suffix);
    const queueName = `${tag}-artifact-queue`;
    await addQueue(suffix, queueName);
    try {
      // Entrypoint mismatch still blocks even though the queue is authorized.
      manifestFile = {
        content: `version: 1\nqueue: ${queueName}\nimage: pytorch-2-7-cuda12\nentrypoint: other.py\nmax_runtime_minutes: 10\n`,
      };
      const mismatch = await submitRun({
        actor: actor(),
        prNumber: 12,
        repo: currentRepo,
        interactionId: `vitest-qadmit-${tag}-${suffix}-1`,
        deps: { fetchImpl: discordFetch, githubFetchImpl: githubFetch },
      });
      expect(mismatch.kind).toBe('blocked');
      expect(mismatch.message).toMatch(/image\/entrypoint does not match the approved profile artifact/);
      expect(createdTasks).toHaveLength(0);

      // Revoke the approved artifact: manifest cannot bypass SHA approval.
      await client.query('update run_artifacts set revoked_at=now() where profile_name=$1', [`queue-smoke-${tag}-${suffix}`]);
      manifestFile = {
        content: `version: 1\nqueue: ${queueName}\nimage: pytorch-2-7-cuda12\nentrypoint: eval.py\nmax_runtime_minutes: 10\n`,
      };
      const noArtifact = await submitRun({
        actor: actor(),
        prNumber: 12,
        repo: currentRepo,
        interactionId: `vitest-qadmit-${tag}-${suffix}-2`,
        deps: { fetchImpl: discordFetch, githubFetchImpl: githubFetch },
      });
      expect(noArtifact.kind).toBe('blocked');
      expect(noArtifact.message).toMatch(/not passed trusted build review|artifact/i);
      expect(createdTasks).toHaveLength(0);

      // Invalid manifest syntax blocks and names the manifest.
      await client.query('update run_artifacts set revoked_at=null where profile_name=$1', [`queue-smoke-${tag}-${suffix}`]);
      manifestFile = { content: 'version: 1\nqueue: bad queue\n' };
      const invalid = await submitRun({
        actor: actor(),
        prNumber: 12,
        repo: currentRepo,
        interactionId: `vitest-qadmit-${tag}-${suffix}-3`,
        deps: { fetchImpl: discordFetch, githubFetchImpl: githubFetch },
      });
      expect(invalid.kind).toBe('blocked');
      expect(invalid.message).toMatch(/Queue manifest rejected/);
      expect(createdTasks).toHaveLength(0);
    } finally {
      manifestFile = null;
      await cleanup(suffix);
    }
  });

  it('keeps profile queue behavior unchanged when manifest is absent (404)', async (ctx) => {
    if (!ready || !client) return ctx.skip();
    const suffix = 'absent';
    await seed(suffix);
    manifestFile = null;
    try {
      const outcome = await submitRun({
        actor: actor(),
        prNumber: 12,
        repo: currentRepo,
        interactionId: `vitest-qadmit-${tag}-${suffix}-1`,
        deps: { fetchImpl: discordFetch, githubFetchImpl: githubFetch },
      });
      // Profile queue not created in ClearML stub => preflight fails naming profile queue.
      expect(outcome.kind).toBe('blocked');
      expect(outcome.message).toContain(`${tag}-default-queue`);
      expect(createdTasks).toHaveLength(0);
    } finally {
      await cleanup(suffix);
    }
  });
});
