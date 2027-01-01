/**
 * File: tests/discord-route.test.ts
 * Purpose: Real HTTP-handler proof for the signed Discord interactions route:
 *          Ed25519 signatures over timestamp + raw body through POST, signed
 *          PING, bad/stale signature rejection, disabled-config fail-closed,
 *          signed /ventero run pr:12 admitted end to end with local fixtures,
 *          duplicate interaction replay without a second run, and membership
 *          failure fail-closed. DB-backed cases skip cleanly without PostgreSQL.
 * Backlinks: src/routes/api/v1/discord/interactions/+server.ts,
 *            src/lib/server/discord/signature.ts,
 *            src/lib/server/discord/interactions.ts
 * Last: 2027-01-01
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { POST } from '../src/routes/api/v1/discord/interactions/+server';
import { waitForRunWork } from '$lib/server/discord/interactions';

const url = process.env.DATABASE_URL || 'postgresql://ventero:ventero@localhost:5432/ventero';
let ready = false;
let client: Client | null = null;

function edPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  return { publicKeyHex: spki.subarray(spki.length - 32).toString('hex'), privateKey };
}

const ed = edPair();
const otherEd = edPair();

function signBody(privateKey: KeyObject, timestamp: string, body: string): string {
  return sign(
    null,
    Buffer.concat([Buffer.from(timestamp, 'utf8'), Buffer.from(body, 'utf8')]),
    privateKey,
  ).toString('hex');
}

const envValues = {
  APP_ENV: 'development',
  VENTERO_EXECUTION_MODE: 'simulation',
  SIMULATION_STEP_MS: '10000',
  DISCORD_INTERACTIONS_ENABLED: 'true',
  DISCORD_PUBLIC_KEY: ed.publicKeyHex,
  DISCORD_BOT_TOKEN: 'bot-token-placeholder',
  DISCORD_CLIENT_ID: '123456789012345678',
  DISCORD_GUILD_ID: '223456789012345678',
  DISCORD_ALLOWED_CHANNEL_IDS: '523456789012345678',
  DISCORD_ROLE_ADMIN: '323456789012345678',
  DISCORD_ROLE_RESEARCHER: '423456789012345678',
  DISCORD_SUBMISSIONS_ENABLED: 'true',
};
const savedEnv: Record<string, string | undefined> = {};
const ACTOR = '910000000000000001';
const RESOURCE_ROLES = [envValues.DISCORD_ROLE_RESEARCHER];

let rsaKeyDir = '';
let rsaKeyPath = '';

interface FetchState {
  failMembers: boolean;
  contents: string[];
  repo: string;
  headSha: string;
}
const state: FetchState = { failMembers: false, contents: [], repo: '', headSha: '' };

function sha(seed: string): string {
  return seed.repeat(40).slice(0, 40);
}

function prFixture(repo: string, headSha: string) {
  return {
    number: 12,
    state: 'open',
    draft: false,
    html_url: `https://github.com/${repo}/pull/12`,
    base: { sha: sha('b'), repo: { id: '101', full_name: repo } },
    head: { sha: headSha, repo: { id: '101' } },
  };
}

const fixtureFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const u = String(input);
  const parsed = new URL(u);
  const method = init?.method ?? 'GET';
  if (u.includes('/members/')) {
    if (state.failMembers) return new Response('{}', { status: 500 });
    return Response.json({ roles: RESOURCE_ROLES });
  }
  if (method === 'PATCH' && u.includes('/webhooks/') && u.endsWith('/messages/@original')) {
    const body = JSON.parse(String(init?.body ?? '{}')) as { content?: string };
    state.contents.push(body.content ?? '');
    return Response.json({ id: 'msg-1' });
  }
  if (method === 'POST' && parsed.pathname.endsWith('/access_tokens')) {
    return Response.json({ token: 'ghs-test', expires_at: new Date(Date.now() + 3600_000).toISOString() });
  }
  if (method === 'GET' && parsed.pathname === `/repos/${state.repo}/pulls/12`) {
    return Response.json(prFixture(state.repo, state.headSha));
  }
  if (method === 'GET' && /\/issues\/12\/comments$/.test(parsed.pathname)) return Response.json([]);
  throw new Error(`unexpected fetch ${method} ${u}`);
}) as typeof fetch;

async function postSigned(body: string, timestamp: string, signatureHex: string): Promise<Response> {
  const request = new Request('http://localhost/api/v1/discord/interactions', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-signature-ed25519': signatureHex,
      'x-signature-timestamp': timestamp,
    },
    body,
  });
  return (await POST({ request } as Parameters<typeof POST>[0])) as Response;
}

function pingBody(id: string): string {
  return JSON.stringify({ id, application_id: envValues.DISCORD_CLIENT_ID, type: 1 });
}

function runBody(id: string, pr: string): string {
  return JSON.stringify({
    id,
    application_id: envValues.DISCORD_CLIENT_ID,
    type: 2,
    token: 'interaction-token-123',
    guild_id: envValues.DISCORD_GUILD_ID,
    channel_id: envValues.DISCORD_ALLOWED_CHANNEL_IDS,
    member: { user: { id: ACTOR, username: 'tester' }, roles: RESOURCE_ROLES },
    data: {
      name: 'ventero',
      options: [
        { type: 1, name: 'run', options: [{ type: 3, name: 'pr', value: pr }] },
      ],
    },
  });
}

function nowSeconds(offset = 0): string {
  return String(Math.floor(Date.now() / 1000) + offset);
}

async function seedRunFixtures(tag: string, headSha: string) {
  if (!client) return null;
  const imageDigest = `sha256:${'1'.repeat(64)}`;
  const profile = {
    name: `route-smoke-${tag}`,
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
    clearMlQueue: 'vitest-run-queue',
    executionMode: 'simulation',
    primaryMetric: 'smoke_ok',
    metricComparable: false,
    discordLinkApproved: true,
  };
  const repo = `example/route-${tag}`;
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
  await client.query(
    `insert into workers (name, discord_role_id, capability, trust_profile, queue, israfel,
       gpu_type, gpu_memory_gb, supports_bf16, state)
     values ($1,'sim','{}','TRUSTED_SMOKE','vitest-run-queue',true,'NVIDIA GeForce GTX 1050',8,false,'AVAILABLE'),
            ($2,'sim','{}','TRUSTED_SMOKE','vitest-run-queue',true,'NVIDIA GeForce GTX 1050',8,false,'AVAILABLE')`,
    [`vitest-route-worker-${tag}`, `vitest-route-worker2-${tag}`],
  );
  await client.query(
    `insert into run_artifacts (profile_name, profile_version, repository_id, commit_sha,
       image_digest, code_revision, provenance, approved_by, approved_at)
     values ($1,$2,'101',$3,$4,$3,$5::jsonb,'vitest',now())`,
    [
      profile.name,
      profile.version,
      headSha,
      imageDigest,
      JSON.stringify({ build_commit_sha: headSha, image_digest: imageDigest, entrypoint: 'eval.py', builder: 'vitest' }),
    ],
  );
  return { profile, repo };
}

async function cleanup(tag: string, interactionIds: string[]) {
  if (!client) return;
  const runs = await client.query('select id, job_id from runs where project = $1', [`project-${tag}`]);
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
  await client.query('delete from run_artifacts where profile_name = $1', [`route-smoke-${tag}`]);
  await client.query('delete from config_revisions where applied_by = $1', [`vitest-${tag}`]);
  await client.query('delete from workers where name = $1 or name = $2', [
    `vitest-route-worker-${tag}`,
    `vitest-route-worker2-${tag}`,
  ]);
  for (const interactionId of interactionIds) {
    await client.query('delete from discord_interactions where interaction_id = $1', [interactionId]);
  }
}

beforeAll(async () => {
  rsaKeyDir = await mkdtemp(join(tmpdir(), 'ventero-route-'));
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  rsaKeyPath = join(rsaKeyDir, 'github-app.pem');
  await writeFile(rsaKeyPath, privateKey.export({ format: 'pem', type: 'pkcs8' }) as string);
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
  if (rsaKeyDir) await rm(rsaKeyDir, { recursive: true, force: true }).catch(() => {});
});
beforeEach(() => {
  for (const [k, v] of Object.entries(envValues)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  for (const [k, v] of Object.entries({
    GITHUB_APP_ID: '1',
    GITHUB_APP_PRIVATE_KEY_PATH: rsaKeyPath,
    GITHUB_APP_INSTALLATION_ID: '55',
    GITHUB_API_HOST: 'https://github.test',
  })) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  process.env.DISCORD_PUBLIC_KEY = ed.publicKeyHex;
  state.failMembers = false;
  state.contents = [];
  vi.stubGlobal('fetch', fixtureFetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const k of Object.keys(savedEnv)) delete savedEnv[k];
});

describe('signed Discord interactions route', () => {
  it('accepts a real Ed25519 signed PING and rejects bad, missing and stale signatures', async () => {
    const body = pingBody(`vitest-route-ping-${Date.now()}`);
    const ts = nowSeconds();

    const okSig = signBody(ed.privateKey, ts, body);
    const ok = await postSigned(body, ts, okSig);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ type: 1 });

    const bad = await postSigned(body, ts, signBody(otherEd.privateKey, ts, body));
    expect(bad.status).toBe(401);
    expect((await bad.json()).error).toMatch(/signature invalid/);

    const tampered = await postSigned(`${body} `, ts, okSig);
    expect(tampered.status).toBe(401);

    const missing = new Request('http://localhost/api/v1/discord/interactions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    const missingRes = (await POST({ request: missing } as Parameters<typeof POST>[0])) as Response;
    expect(missingRes.status).toBe(401);
    expect((await missingRes.json()).error).toMatch(/signature missing/);

    const oldTs = nowSeconds(-400);
    const stale = await postSigned(body, oldTs, signBody(ed.privateKey, oldTs, body));
    expect(stale.status).toBe(401);
    expect((await stale.json()).error).toMatch(/signature stale/);

    const wrongAppBody = JSON.stringify({
      id: `vitest-route-wrong-app-${Date.now()}`,
      application_id: '999999999999999999',
      type: 1,
    });
    const tsWrongApp = nowSeconds();
    const wrongApp = await postSigned(
      wrongAppBody,
      tsWrongApp,
      signBody(ed.privateKey, tsWrongApp, wrongAppBody),
    );
    expect(wrongApp.status).toBe(401);
    expect((await wrongApp.json()).error).toMatch(/application mismatch/);

    const invalidJson = '{not json';
    const tsInvalidJson = nowSeconds();
    const malformed = await postSigned(
      invalidJson,
      tsInvalidJson,
      signBody(ed.privateKey, tsInvalidJson, invalidJson),
    );
    expect(malformed.status).toBe(400);
    expect((await malformed.json()).error).toMatch(/invalid JSON body/);
  });

  it('fails closed before accepting interactions when interactions are disabled', async () => {
    process.env.DISCORD_INTERACTIONS_ENABLED = 'false';
    const body = pingBody(`vitest-route-disabled-${Date.now()}`);
    const ts = nowSeconds();
    const res = await postSigned(body, ts, signBody(ed.privateKey, ts, body));
    expect(res.status).toBe(404);
    expect((await res.json()).error).toMatch(/disabled/);
  });

  it('admits a signed /ventero run pr:12 over HTTP, replays duplicates once, and denies on membership failure', async () => {
    if (!ready || !client) return;
    const tag = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const headSha = sha('a');
    const fixture = await seedRunFixtures(tag, headSha);
    if (!fixture) return;
    state.repo = fixture.repo;
    state.headSha = headSha;
    const runId = `vitest-route-${tag}-run`;
    const failId = `vitest-route-${tag}-fail`;
    try {
      const runPayload = runBody(runId, '12');
      const ts1 = nowSeconds();
      const res1 = await postSigned(runPayload, ts1, signBody(ed.privateKey, ts1, runPayload));
      expect(res1.status).toBe(200);
      expect(await res1.json()).toEqual({ type: 5, data: { flags: 64 } });

      await waitForRunWork();
      expect(state.contents).toHaveLength(1);
      expect(state.contents[0]).toMatch(/^Run `V-\d+` admitted\.$/);

      const runs = await client.query(
        'select id, display_id, job_id, execution_state, dispatch_state, head_sha, repo from runs where project = $1',
        [`project-${tag}`],
      );
      expect(runs.rowCount).toBe(1);
      expect(['QUEUED', 'RUNNING']).toContain(runs.rows[0].execution_state);
      expect(runs.rows[0].dispatch_state).toBe('enqueued');
      expect(runs.rows[0].head_sha).toBe(headSha);
      expect(runs.rows[0].job_id).toBeTruthy();
      const jobs = await client.query('select state from jobs where id = $1', [runs.rows[0].job_id]);
      expect(jobs.rowCount).toBe(1);
      expect(['QUEUED', 'STARTING', 'RUNNING']).toContain(jobs.rows[0].state);

      // Discord retry: same interaction id, fresh valid signature -> stored response replay, no second run/job/work.
      const ts2 = nowSeconds();
      const replay = await postSigned(runPayload, ts2, signBody(ed.privateKey, ts2, runPayload));
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual({ type: 5, data: { flags: 64 } });
      await waitForRunWork();
      expect(state.contents).toHaveLength(1);
      const runsAfterReplay = await client.query(
        'select count(*)::int as c from runs where project = $1',
        [`project-${tag}`],
      );
      expect(runsAfterReplay.rows[0].c).toBe(1);

      // Replay with a bad signature is rejected before dedup/handler.
      const badReplay = await postSigned(runPayload, ts2, signBody(otherEd.privateKey, ts2, runPayload));
      expect(badReplay.status).toBe(401);

      // Live membership lookup failure fails closed: no second run.
      state.failMembers = true;
      const failPayload = runBody(failId, '12');
      const ts3 = nowSeconds();
      const failRes = await postSigned(failPayload, ts3, signBody(ed.privateKey, ts3, failPayload));
      expect(failRes.status).toBe(200);
      await waitForRunWork();
      expect(state.contents).toHaveLength(2);
      expect(state.contents[1]).toMatch(/^Could not verify current guild membership right now\. Fail-closed: no run was created\.$/);
      const runsAfterFail = await client.query(
        'select count(*)::int as c from runs where project = $1',
        [`project-${tag}`],
      );
      expect(runsAfterFail.rows[0].c).toBe(1);
      const interactions = await client.query(
        'select interaction_id, status from discord_interactions where interaction_id = any($1)',
        [[runId, failId]],
      );
      expect(interactions.rowCount).toBe(2);
      expect(interactions.rows.every((r) => r.status === 'completed')).toBe(true);
      expect(interactions.rows.find((r) => r.interaction_id === runId)?.status).toBe('completed');
      expect(interactions.rows.find((r) => r.interaction_id === failId)?.status).toBe('completed');
    } finally {
      await cleanup(tag, [runId, failId]);
    }
  });
});
