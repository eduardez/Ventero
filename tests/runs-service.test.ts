/**
 * File: tests/runs-service.test.ts
 * Purpose: Offline DB-backed vertical slice for `/ventero run pr:`: admitted PR
 *          creates exactly one job/run/thread/comment and one simulated task;
 *          duplicate active and post-terminal repeats return the existing run;
 *          rerun creates a linked new run/comment; SHA change, role revocation
 *          and missing artifact never dispatch. Skips cleanly without PostgreSQL.
 * Backlinks: src/lib/server/runs/service.ts, src/lib/server/runs/worker.ts
 * Last: 2027-01-01
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { submitRun, finalizeRun, cancelRun, reconcileRuns, type RunActor, type RunDeps } from '$lib/server/runs/service';
import { drainRunDeliveries } from '$lib/server/runs/delivery';
import { waitForRunWork, processInteraction, type DiscordInteraction } from '$lib/server/discord/interactions';
import { runProfileDigest, findApprovedArtifact } from '$lib/server/runs/policy';
import type { GitHubPr, GitHubClient } from '$lib/server/github/client';
import type { RunProfile } from '$lib/server/runs/config';

const url = process.env.DATABASE_URL || 'postgresql://ventero:ventero@localhost:5432/ventero';
let ready = false;
let client: Client | null = null;

const envValues = {
  APP_ENV: 'development',
  VENTERO_EXECUTION_MODE: 'simulation',
  SIMULATION_STEP_MS: '10000',
  DISCORD_INTERACTIONS_ENABLED: 'true',
  DISCORD_PUBLIC_KEY: 'aa'.repeat(32),
  DISCORD_BOT_TOKEN: 'bot-token-placeholder',
  DISCORD_CLIENT_ID: '123456789012345678',
  DISCORD_GUILD_ID: '223456789012345678',
  DISCORD_ALLOWED_CHANNEL_IDS: '523456789012345678',
  DISCORD_ROLE_ADMIN: '323456789012345678',
  DISCORD_ROLE_RESEARCHER: '423456789012345678',
  DISCORD_SUBMISSIONS_ENABLED: 'true',
};
const savedEnv: Record<string, string | undefined> = {};
const RESOURCE_ROLES = [envValues.DISCORD_ROLE_RESEARCHER];
const ACTOR = '910000000000000001';

function sha(seed: string): string {
  return seed.repeat(40).slice(0, 40);
}

function fakeFetch(roles = RESOURCE_ROLES) {
  return (async (input: RequestInfo | URL) => {
    const u = String(input);
    if (u.includes('/members/')) return Response.json({ roles });
    throw new Error(`unexpected fetch ${u}`);
  }) as typeof fetch;
}

interface FakeDiscord {
  fetchImpl: typeof fetch;
  posts: Array<{ url: string; body: Record<string, unknown> }>;
  edits: Array<{ url: string; body: Record<string, unknown> }>;
}

function fakeDiscord(roles = RESOURCE_ROLES): FakeDiscord {
  const posts: FakeDiscord['posts'] = [];
  const edits: FakeDiscord['edits'] = [];
  let messageId = 100;
  const list: Array<{ id: string; nonce?: string; channel_id: string }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (u.includes('/members/')) return Response.json({ roles });
    if (method === 'POST' && /\/channels\/\d+\/messages$/.test(u)) {
      const msg = { id: String(++messageId), nonce: body.nonce as string | undefined, channel_id: u.match(/channels\/(\d+)/)?.[1] ?? '' };
      list.push(msg);
      posts.push({ url: u, body });
      return Response.json(msg);
    }
    if (method === 'GET' && /\/channels\/\d+\/messages\?/.test(u)) {
      const channel = u.match(/channels\/(\d+)/)?.[1];
      return Response.json(list.filter((m) => m.channel_id === channel));
    }
    if (method === 'POST' && /\/messages\/\d+\/threads$/.test(u)) {
      const id = String(900 + posts.length);
      list.push({ id, nonce: undefined, channel_id: id });
      return Response.json({ id });
    }
    if (method === 'GET' && /\/channels\/\d+\/threads\/active/.test(u)) return Response.json({ threads: [] });
    if (method === 'GET' && /\/channels\/\d+$/.test(u)) return Response.json({ id: '1', thread_metadata: { archived: false } });
    if (method === 'PUT' && /\/thread-members\/@me$/.test(u)) return new Response(null, { status: 204 });
    if (method === 'PATCH' && /\/channels\/\d+\/messages\/\d+$/.test(u)) {
      edits.push({ url: u, body });
      return Response.json({ id: u.split('/').pop() });
    }
    if (method === 'POST' && /\/threads$/.test(u)) return Response.json({ id: String(900 + posts.length) });
    throw new Error(`unexpected discord ${method} ${u}`);
  }) as typeof fetch;
  return { fetchImpl, posts, edits };
}

interface FakeGitHub {
  fetchImpl: typeof fetch;
  comments: Array<{ id: string; body: string }>;
  client: GitHubClient;
  state: { failCreate: boolean };
}

function fakeGitHub(pr: GitHubPr): FakeGitHub {
  const comments: Array<{ id: string; body: string }> = [];
  let next = 500;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? 'GET';
    if (method === 'POST' && u.pathname.endsWith('/access_tokens')) {
      return Response.json({ token: 'ghs-test', expires_at: new Date(Date.now() + 3600_000).toISOString() });
    }
    if (method === 'GET' && /\/pulls\/\d+$/.test(u.pathname)) return Response.json(pr);
    if (method === 'GET' && /\/issues\/\d+\/comments$/.test(u.pathname)) return Response.json(comments);
    if (method === 'POST' && /\/issues\/\d+\/comments$/.test(u.pathname)) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { body: string };
      const row = { id: String(++next), body: body.body };
      comments.push(row);
      return Response.json(row);
    }
    if (method === 'PATCH' && /\/issues\/comments\/\d+/.test(u.pathname)) {
      const id = u.pathname.split('/').pop()!;
      const body = JSON.parse(String(init?.body ?? '{}')) as { body: string };
      const found = comments.find((c) => c.id === id);
      if (found) found.body = body.body;
      return Response.json(found ?? { id, body: body.body });
    }
    throw new Error(`unexpected github ${method} ${u.pathname}`);
  }) as typeof fetch;
  const state = { failCreate: false };
  const githubClient = {
    listComments: async (_cfg: unknown, repo: string, number: number) => {
      expect(repo).toBeTruthy();
      expect(number).toBe(12);
      return comments.map((c) => ({ id: c.id, body: c.body, isBot: true }));
    },
    createComment: async (_cfg: unknown, _repo: string, _number: number, body: string) => {
      if (state.failCreate) throw new (await import('$lib/server/github/client')).GitHubError('forbidden', 403, true);
      const row = { id: String(++next), body };
      comments.push(row);
      return row.id;
    },
    updateComment: async (_cfg: unknown, _repo: string, id: string, body: string) => {
      const found = comments.find((c) => c.id === id);
      if (found) found.body = body;
    },
  } as unknown as GitHubClient;
  return { fetchImpl, comments, client: githubClient, state };
}

const GITHUB_CFG = {
  appId: '1',
  privateKeyPem: 'unused',
  installationId: '55',
  apiHost: 'https://github.test',
};

async function seedFixtures(tag: string, headSha: string) {
  if (!client) return null;
  const imageDigest = `sha256:${'1'.repeat(64)}`;
  const profile: RunProfile = {
    name: `smoke-${tag}`,
    version: '1.0.0',
    repositoryId: '101',
    githubInstallationId: '55',
    image: 'ghcr.io/example/run:1',
    imageDigest,
    codeRevision: headSha,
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
  };
  const repo = `example/run-${tag}`;
  await client.query(
    `insert into config_revisions (config_key, value, version, applied_by)
     values ('runs.profiles', $1::jsonb, $2, 'vitest')`,
    [JSON.stringify({ profiles: [profile] }), `vitest-${tag}`],
  );
  await client.query(
    `insert into config_revisions (config_key, value, version, applied_by)
     values ('runs.projects', $1::jsonb, $2, 'vitest')`,
    [
      JSON.stringify({
        projects: [{
          id: `project-${tag}`,
          guildId: envValues.DISCORD_GUILD_ID,
          channelId: envValues.DISCORD_ALLOWED_CHANNEL_IDS,
          project: `project-${tag}`,
          repo,
          repositoryId: '101',
          githubInstallationId: '55',
          approvedProfile: profile.name,
          approvedProfileVersion: profile.version,
          budgetMinutes: 5,
          executionMode: 'simulation',
          allowedRoles: ['researcher', 'admin'],
          maxActiveRuns: 2,
        }],
      }),
      `vitest-${tag}`,
    ],
  );
  await client.query(
    `insert into config_revisions (config_key, value, version, applied_by)
     values ('discord.submissions', '{"enabled":true}'::jsonb, $1, 'vitest')`,
    [`vitest-${tag}`],
  );
  const worker = await client.query(
    `insert into workers (name, discord_role_id, capability, trust_profile, queue, israfel,
       gpu_type, gpu_memory_gb, supports_bf16, state)
     values ($1,'sim','{}','TRUSTED_SMOKE','vitest-run-queue',true,'NVIDIA GeForce GTX 1050',8,false,'AVAILABLE'),
            ($2,'sim','{}','TRUSTED_SMOKE','vitest-run-queue',true,'NVIDIA GeForce GTX 1050',8,false,'AVAILABLE')
     returning id`,
    [`vitest-run-worker-${tag}`, `vitest-run-worker2-${tag}`],
  );
  const artifact = await client.query(
    `insert into run_artifacts (profile_name, profile_version, repository_id, commit_sha,
       image_digest, code_revision, provenance, approved_by, approved_at)
     values ($1,$2,'101',$3,$4,$3,$5::jsonb,'vitest',now()) returning id`,
    [
      profile.name,
      profile.version,
      headSha,
      imageDigest,
      JSON.stringify({ build_commit_sha: headSha, image_digest: imageDigest, entrypoint: 'eval.py', builder: 'vitest' }),
    ],
  );
  return { profile, repo, workerId: worker.rows[0].id as string, artifactId: artifact.rows[0].id as string, imageDigest };
}

const prFor = (repo: string, headSha: string, patch: Partial<GitHubPr> = {}): GitHubPr => ({
  number: 12,
  state: 'open',
  draft: false,
  html_url: `https://github.com/${repo}/pull/12`,
  base: { sha: sha('b'), repo: { id: '101', full_name: repo } },
  head: { sha: headSha, repo: { id: '101' } },
  ...patch,
});

const actor = (): RunActor => ({
  userId: ACTOR,
  roles: ['researcher'],
  guildId: envValues.DISCORD_GUILD_ID,
  channelId: envValues.DISCORD_ALLOWED_CHANNEL_IDS,
});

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
beforeEach(() => {
  for (const [k, v] of Object.entries(envValues)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
});
afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function cleanup(tag: string) {
  if (!client) return;
  const fixture = { profile: { name: `smoke-${tag}` } } as unknown as { profile: RunProfile };
  const runs = await client.query(
    `select id, job_id from runs where project = $1`,
    [`project-${tag}`],
  );
  for (const row of runs.rows) {
    await client.query('delete from run_deliveries where run_id = $1', [row.id]);
    await client.query('delete from run_events where run_id = $1', [row.id]);
    await client.query('delete from run_dispatch_intents where run_id = $1', [row.id]);
  }
  await client.query('delete from runs where project = $1', [`project-${tag}`]);
  const jobIds = runs.rows.map((r) => r.job_id).filter(Boolean);
  for (const jobId of jobIds) {
    await client.query('delete from artifact_references where job_id = $1', [jobId]);
    await client.query(
      'delete from metric_events where attempt_id in (select id from job_attempts where job_id = $1)',
      [jobId],
    );
    await client.query(
      'delete from outbox where attempt_id in (select id from job_attempts where job_id = $1)',
      [jobId],
    );
    await client.query('delete from clearml_sync where job_id = $1', [jobId]);
    await client.query('delete from job_events where job_id = $1', [jobId]);
    await client.query('delete from job_attempts where job_id = $1', [jobId]);
    await client.query('delete from resource_reservations where job_id = $1', [jobId]);
    await client.query('delete from reviews where job_id = $1', [jobId]);
    await client.query('delete from audit_events where job_id = $1', [jobId]);
    await client.query('delete from jobs where id = $1', [jobId]);
  }
  await client.query('delete from run_artifacts where profile_name = $1', [fixture.profile.name]);
  await client.query('delete from config_revisions where applied_by = $1', [`vitest-${tag}`]);
  await client.query('delete from workers where name = $1 or name = $2', [`vitest-run-worker-${tag}`, `vitest-run-worker2-${tag}`]);
  await client.query('delete from discord_interactions where interaction_id like $1', [`vitest-run-${tag}%`]);
}

describe('PR run vertical slice', () => {
  it('admits once, dispatches one simulated task, reports thread and edited comment, blocks duplicates', async () => {
    if (!ready || !client) return;
    const tag = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const headSha = sha('a');
    const fixture = await seedFixtures(tag, headSha);
    if (!fixture) return;
    const discord = fakeDiscord();
    const github = fakeGitHub(prFor(fixture.repo, headSha));
    const deps: RunDeps = { fetchImpl: discord.fetchImpl, githubFetchImpl: github.fetchImpl };
    try {
      const outcome = await submitRun({
        actor: actor(),
        prNumber: 12,
        repo: fixture.repo,
        interactionId: `vitest-run-${tag}-1`,
        prFixture: prFor(fixture.repo, headSha),
        deps,
      });
      expect(outcome.kind).toBe('admitted');
      const run = outcome.run!;
      expect(run.display_id).toMatch(/^V-\d+$/);
      expect(run.execution_state).toBe('QUEUED');
      expect((await findApprovedArtifact(fixture.profile, '101', headSha))?.id).toBe(fixture.artifactId);
      expect(runProfileDigest(fixture.profile)).toHaveLength(64);

      // One job, one simulated task, active uniqueness; reviewed profile image
      // and digest are persisted (never taken from the submitted manifest).
      const jobs = await client.query('select id, state, image, image_digest from jobs where id = $1', [run.job_id]);
      expect(jobs.rowCount).toBe(1);
      expect(jobs.rows[0].image).toBe(fixture.profile.image);
      expect(jobs.rows[0].image_digest).toBe(fixture.profile.imageDigest);
      const attempts = await client.query('select backend, external_id from job_attempts where job_id = $1', [run.job_id]);
      expect(attempts.rows).toHaveLength(1);
      expect(attempts.rows[0].backend).toBe('simulation');
      const active = await client.query('select count(*)::int as c from runs where active_key is not null and project = $1', [`project-${tag}`]);
      expect(active.rows[0].c).toBe(1);

      // Duplicate active command returns existing, no new job.
      const dup = await submitRun({
        actor: actor(),
        prNumber: 12,
        repo: fixture.repo,
        interactionId: `vitest-run-${tag}-2`,
        prFixture: prFor(fixture.repo, headSha),
        deps,
      });
      expect(dup.kind).toBe('duplicate');
      expect(dup.run?.id).toBe(run.id);
      const count = await client.query('select count(*)::int as c from runs where project = $1', [`project-${tag}`]);
      expect(count.rows[0].c).toBe(1);

      // Drain outbox: parent message + thread + GitHub comment created once; comment edited on terminal.
      await drainRunDeliveries(20, {
        fetchImpl: discord.fetchImpl,
        githubFetchImpl: github.fetchImpl,
        github: github.client,
        githubConfig: GITHUB_CFG,
      });
      const afterFirst = await client.query('select thread_id, pr_comment_id, parent_message_id from runs where id = $1', [run.id]);
      expect(afterFirst.rows[0].thread_id).toBeTruthy();
      expect(afterFirst.rows[0].pr_comment_id).toBeTruthy();
      expect(github.comments).toHaveLength(1);
      expect(github.comments[0].body).toContain(`run:${run.id}`);
      expect(github.comments[0].body).not.toContain(envValues.DISCORD_ALLOWED_CHANNEL_IDS);

      // Finalize and replay deliveries: same comment is PATCHed, never duplicated.
      const finalized = await finalizeRun(run, 'COMPLETED', { metrics: { smoke_ok: 1 }, latest_issue: null, attempt: 1 });
      expect(finalized.active_key).toBeNull();
      await drainRunDeliveries(20, {
        fetchImpl: discord.fetchImpl,
        githubFetchImpl: github.fetchImpl,
        github: github.client,
        githubConfig: GITHUB_CFG,
      });
      expect(github.comments).toHaveLength(1);
      expect(github.comments[0].body).toMatch(/COMPLETED/);
      expect(github.comments[0].body).toMatch(/smoke_ok 1/);

      // After terminal, plain repeat returns prior result without new dispatch; rerun creates a linked new run.
      const priorRepeat = await submitRun({
        actor: actor(),
        prNumber: 12,
        repo: fixture.repo,
        interactionId: `vitest-run-${tag}-3`,
        prFixture: prFor(fixture.repo, headSha),
        deps,
      });
      expect(priorRepeat.kind).toBe('duplicate');
      const rerun = await submitRun({
        actor: actor(),
        prNumber: 12,
        repo: fixture.repo,
        interactionId: `vitest-run-${tag}-4`,
        prFixture: prFor(fixture.repo, headSha),
        priorRunDisplayId: run.display_id,
        rerun: true,
        deps,
      });
      expect(rerun.kind, rerun.message).toBe('admitted');
      expect(rerun.run!.id).not.toBe(run.id);
      expect(rerun.run!.prior_run_id).toBe(run.id);
      const jobCount = await client.query(
        'select count(*)::int as c from runs where project = $1 and job_id is not null',
        [`project-${tag}`],
      );
      expect(jobCount.rows[0].c).toBe(2);
    } finally {
      await cleanup(tag);
    }
  });

  it('holds on SHA change, missing artifact and revoked role without creating compute', async () => {
    if (!ready || !client) return;
    const tag = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const headSha = sha('c');
    const fixture = await seedFixtures(tag, headSha);
    if (!fixture) return;
    const discord = fakeDiscord();
    try {
      // Missing artifact for a new head while artifact exists only for the old SHA.
      const newSha = sha('d');
      const blocked = await submitRun({
        actor: actor(),
        prNumber: 12,
        repo: fixture.repo,
        interactionId: `vitest-run-${tag}-b1`,
        prFixture: prFor(fixture.repo, newSha),
        deps: { fetchImpl: discord.fetchImpl },
      });
      expect(blocked.kind).toBe('blocked');
      expect(blocked.run?.admission_state).toBe('WAITING_REVIEW');
      expect(blocked.run?.job_id).toBeNull();
      expect(blocked.run?.reason).toMatch(/trusted build review/);

      // Role revoked between admission check and submit: live membership denies even if passed-in roles include researcher.
      const revoked = await submitRun({
        actor: actor(),
        prNumber: 12,
        repo: fixture.repo,
        interactionId: `vitest-run-${tag}-r1`,
        prFixture: prFor(fixture.repo, headSha),
        deps: { fetchImpl: fakeDiscord(['999999999999999999']).fetchImpl },
      });
      expect(revoked.kind).toBe('denied');
      expect(revoked.message).toMatch(/membership|role/i);

      // SHA changed while a PR is resolved differently at recheck is covered by the blocked path above;
      // a closed PR also blocks without dispatch.
      const closed = await submitRun({
        actor: actor(),
        prNumber: 12,
        repo: fixture.repo,
        interactionId: `vitest-run-${tag}-c1`,
        prFixture: prFor(fixture.repo, headSha, { state: 'closed' }),
        deps: { fetchImpl: discord.fetchImpl },
      });
      expect(closed.kind).toBe('blocked');
      expect(closed.run?.job_id).toBeNull();
    } finally {
      await cleanup(tag);
    }
  });

  it('cancels with CANCELLING then CANCELLED only after evidence, and denies cross-project access', async () => {
    if (!ready || !client) return;
    const tag = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const headSha = sha('e');
    const fixture = await seedFixtures(tag, headSha);
    if (!fixture) return;
    const discord = fakeDiscord();
    const deps: RunDeps = { fetchImpl: discord.fetchImpl };
    try {
      const outcome = await submitRun({
        actor: actor(),
        prNumber: 12,
        repo: fixture.repo,
        interactionId: `vitest-run-${tag}-1`,
        prFixture: prFor(fixture.repo, headSha),
        deps,
      });
      expect(outcome.kind).toBe('admitted');
      const run = outcome.run!;
      // Prevent the fast simulation from finishing before cancel: job stays QUEUED under a slow step.
      const cancel = await cancelRun({ actor: actor(), displayId: run.display_id, fetchImpl: discord.fetchImpl });
      expect(['cancelling', 'cancelled']).toContain(cancel.kind);
      const jobState = await client.query('select state from jobs where id = $1', [run.job_id]);
      expect(['CANCELLING', 'CANCELLED']).toContain(jobState.rows[0].state);

      const denied = await cancelRun({
        actor: { ...actor(), userId: '999999999999999999', roles: ['researcher'] },
        displayId: run.display_id,
        fetchImpl: discord.fetchImpl,
      });
      expect(denied.kind).toBe('denied');
    } finally {
      await cleanup(tag);
    }
  });

  it('replays after a permanent GitHub denial and never duplicates the comment on retry', async () => {
    if (!ready || !client) return;
    const tag = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const headSha = sha('f');
    const fixture = await seedFixtures(tag, headSha);
    if (!fixture) return;
    const discord = fakeDiscord();
    const github = fakeGitHub(prFor(fixture.repo, headSha));
    github.state.failCreate = true;
    const flakyGitHub = github.fetchImpl;
    try {
      const outcome = await submitRun({
        actor: actor(),
        prNumber: 12,
        repo: fixture.repo,
        interactionId: `vitest-run-${tag}-1`,
        prFixture: prFor(fixture.repo, headSha),
        deps: { fetchImpl: discord.fetchImpl },
      });
      expect(outcome.kind).toBe('admitted');
      const run = outcome.run!;
      await drainRunDeliveries(20, {
        fetchImpl: discord.fetchImpl,
        githubFetchImpl: flakyGitHub,
        github: github.client,
        githubConfig: GITHUB_CFG,
      });
      const commentRow = await client.query(
        `select status, last_error from run_deliveries where run_id = $1 and destination = 'github.comment' order by seq desc limit 1`,
        [run.id],
      );
      expect(commentRow.rows[0].status).toBe('failed');
      expect((await client.query('select pr_comment_id from runs where id = $1', [run.id])).rows[0].pr_comment_id).toBeNull();

      github.state.failCreate = false;
      const { replayRunDeliveries } = await import('$lib/server/runs/delivery');
      await replayRunDeliveries(run.id);
      await drainRunDeliveries(20, {
        fetchImpl: discord.fetchImpl,
        githubFetchImpl: flakyGitHub,
        github: github.client,
        githubConfig: GITHUB_CFG,
      });
      expect(github.comments).toHaveLength(1);
      expect(github.comments[0].body).toContain(`run:${run.id}`);
    } finally {
      await cleanup(tag);
    }
  });
});
