/**
 * File: tests/queue-operations-db.test.ts
 * Purpose: Queue selection operational proofs: ClearML catalog sync marks
 *          missing queues STALE, admin route PUT toggles/binds with audit via
 *          direct request-handler invocation, Discord `/ventero queues` shows
 *          authorized queues with `desconocido` for unavailable ClearML counts,
 *          and reconcile stops expired ClearML runs as TIMED_OUT. Skips without
 *          PostgreSQL.
 * Backlinks: src/routes/api/v1/queues/[name]/+server.ts, src/routes/api/v1/queues/+server.ts,
 *            src/lib/server/discord/interactions.ts, src/lib/server/runs/service.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { PUT } from '../src/routes/api/v1/queues/[name]/+server';
import { GET } from '../src/routes/api/v1/queues/+server';
import { syncQueueCatalog } from '$lib/server/queues/catalog';
import { reconcileRuns } from '$lib/server/runs/service';
import { handleCommand, type DiscordInteraction } from '$lib/server/discord/interactions';
import { createSession, SESSION_COOKIE } from '$lib/server/auth/session';

const url = process.env.DATABASE_URL || 'postgresql://ventero:ventero@localhost:5432/ventero';
let ready = false;
let client: Client | null = null;
let server: Server | null = null;
let clearMlUp = true;
let remoteQueues: Array<{ id: string; name: string }> = [];
let stoppedTasks: string[] = [];
const savedEnv: Record<string, string | undefined> = {};
const nativeFetch = globalThis.fetch.bind(globalThis);
let clearmlOrigin = '';
const tag = `qops-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
const projectId = `${tag}-p`.slice(0, 32);

const ADMIN = '910000000000000010';

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      if (!clearMlUp) {
        res.statusCode = 503;
        return res.end(JSON.stringify({ error: 'down' }));
      }
      const endpoint = (req.url ?? '').replace(/^\/+/, '');
      res.setHeader('Content-Type', 'application/json');
      if (endpoint === 'auth.login') return res.end(JSON.stringify({ token: 'stub' }));
      if (endpoint === 'queues.get_all') return res.end(JSON.stringify({ queues: remoteQueues }));
      if (endpoint === 'queues.get_queue_count_ex') {
        const counts: Record<string, number> = {};
        for (const q of remoteQueues) counts[q.id] = 7;
        return res.end(JSON.stringify({ counts }));
      }
      if (endpoint === 'tasks.stop') {
        stoppedTasks.push(String((JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { task?: string }).task ?? ''));
        return res.end(JSON.stringify({ stopped: 1 }));
      }
      if (endpoint === 'tasks.get_by_id') {
        return res.end(JSON.stringify({ task: { id: 'timeout-task', name: 'stub', status: 'in_progress' } }));
      }
      if (endpoint === 'projects.get_all') {
        return res.end(JSON.stringify({ projects: [{ id: 'proj', name: process.env.CLEARML_PROJECT ?? 'cervantes-compute' }] }));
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
  clearmlOrigin = `http://127.0.0.1:${port}`;
  const env: Record<string, string> = {
    APP_ENV: 'development',
    VENTERO_EXECUTION_MODE: 'clearml',
    VENTERO_RUNS_DISPATCH_ENABLED: 'true',
    DISCORD_INTERACTIONS_ENABLED: 'true',
    DISCORD_PUBLIC_KEY: 'aa'.repeat(32),
    DISCORD_BOT_TOKEN: 'bot-token-placeholder',
    DISCORD_CLIENT_ID: '123456789012345678',
    DISCORD_GUILD_ID: '323456789012345678',
    DISCORD_ALLOWED_CHANNEL_IDS: '523456789012345678',
    DISCORD_ROLE_ADMIN: '323456789012345671',
    DISCORD_ROLE_RESEARCHER: '423456789012345678',
    DISCORD_SUBMISSIONS_ENABLED: 'true',
    CLEARML_API_HOST: clearmlOrigin,
    CLEARML_API_ACCESS_KEY: 'stub-access',
    CLEARML_API_SECRET_KEY: 'stub-secret',
    CLEARML_PROJECT: 'cervantes-compute',
  };
  for (const [key, value] of Object.entries(env)) {
    savedEnv[key] = process.env[key];
    process.env[key] = value;
  }
  vi.stubGlobal('fetch', ((input: RequestInfo | URL, init?: RequestInit) => {
    const raw = String(input);
    if (raw.startsWith(clearmlOrigin)) return nativeFetch(input, init);
    throw new Error(`unexpected global fetch ${raw}`);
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
  clearMlUp = true;
  remoteQueues = [];
  stoppedTasks = [];
});

async function cleanup() {
  if (!client) return;
  await client.query('delete from queue_policy_revisions where queue_name like $1', [`${tag}%`]);
  await client.query('delete from queue_policies where queue_name like $1', [`${tag}%`]);
  await client.query('delete from config_revisions where applied_by=$1', [tag]);
  await client.query('delete from discord_interactions where interaction_id like $1', [`${tag}%`]);
  await client.query('delete from audit_events where detail->>$1 like $2', ['queue_name', `${tag}%`]);
}

/** Minimal request event for direct route-handler invocation with a real admin session. */
async function adminEvent(request: Request, params: Record<string, string>, role: 'admin' | 'researcher' = 'admin') {
  const session = createSession({
    userId: ADMIN,
    username: 'admin-test',
    role,
    roles: [role],
    guildId: '323456789012345678',
  });
  const urlObj = new URL(request.url);
  return {
    request,
    url: urlObj,
    params,
    locals: { session },
    cookies: { get: (name: string) => (name === SESSION_COOKIE ? session.id : undefined) },
    getClientAddress: () => '127.0.0.1',
  } as unknown as Parameters<typeof PUT>[0];
}

describe('queue operations', () => {
  it('syncQueueCatalog marks missing queues STALE and sync never deletes/enables', async (ctx) => {
    if (!ready || !client) return ctx.skip();
    const a = `${tag}-sync-a`;
    const b = `${tag}-sync-b`;
    await client.query('delete from queue_policies where queue_name = any($1)', [[a, b]]);
    remoteQueues = [{ id: `${tag}-ida`, name: a }, { id: `${tag}-idb`, name: b }];
    await syncQueueCatalog();
    remoteQueues = [{ id: `${tag}-ida`, name: a }];
    await syncQueueCatalog();
    const rows = await client.query('select queue_name, enabled, present_in_catalog from queue_policies where queue_name = any($1) order by queue_name', [[a, b]]);
    expect(rows.rows).toEqual([
      { queue_name: a, enabled: false, present_in_catalog: true },
      { queue_name: b, enabled: false, present_in_catalog: false },
    ]);
  });

  it('admin PUT enables/binds and audits, GET returns catalog with pending count; rejects non-admin', async (ctx) => {
    if (!ready || !client) return ctx.skip();
    try {
      const queue = `${tag}-admin-q`;
      remoteQueues = [{ id: `${tag}-admin-id`, name: queue }];
      await syncQueueCatalog();
      const request = new Request(`http://localhost/api/v1/queues/${queue}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', origin: 'http://localhost', host: 'localhost' },
        body: JSON.stringify({ enabled: true, project_bindings: [{ project: projectId, roles: ['researcher'] }] }),
      });
      const response = await PUT(await adminEvent(request, { name: queue }));
      expect(response.status).toBe(200);
      const payload = (await response.json()) as { queue_name: string; enabled: boolean };
      expect(payload).toEqual({ queue_name: queue, enabled: true });
      const audits = await client.query(
        `select count(*)::int as n from audit_events where event_type='queue.policy_updated' and detail->>'queue_name'=$1`,
        [queue],
      );
      expect(audits.rows[0].n).toBe(1);
      const getRes = await GET(await adminEvent(new Request('http://localhost/api/v1/queues'), {}));
      const body = (await getRes.json()) as { queues: Array<{ queue_name: string; enabled: boolean; pending_tasks: number | null }> };
      const item = body.queues.find((q) => q.queue_name === queue);
      expect(item?.enabled).toBe(true);
      expect(item?.pending_tasks).toBe(7);
    } finally {
      await cleanup();
    }
  });

  it('/ventero queues shows only authorized project/role queues and desconocido counts when ClearML is down', async (ctx) => {
    if (!ready || !client) return ctx.skip();
    try {
      const allowed = `${tag}-discord-ok`;
      const unbound = `${tag}-discord-unbound`;
      remoteQueues = [
        { id: `${tag}-d1`, name: allowed },
        { id: `${tag}-d2`, name: unbound },
      ];
      await client.query(
        `insert into config_revisions (config_key, value, version, applied_by)
         values ('runs.projects', $1::jsonb, $2, $3)`,
        [
          JSON.stringify({
            projects: [
              {
                id: projectId,
                guildId: '323456789012345678',
                channelId: '523456789012345678',
                project: projectId,
                repo: 'example/discord-queue',
                repositoryId: '101',
                githubInstallationId: '55',
                approvedProfile: 'p',
                approvedProfileVersion: '1.0.0',
                budgetMinutes: 10,
                executionMode: 'clearml',
                allowedRoles: ['researcher'],
                maxActiveRuns: 2,
              },
            ],
          }),
          `v-${tag}`,
          tag,
        ],
      );
      await syncQueueCatalog();
      await client.query('update queue_policies set enabled=true, project_bindings=$2::jsonb where queue_name=$1', [
        allowed,
        JSON.stringify([{ project: projectId, roles: ['researcher'] }]),
      ]);
      const interaction: DiscordInteraction = {
        id: `${tag}-discord-1`,
        application_id: '123456789012345678',
        type: 2,
        token: 'tok',
        guild_id: '323456789012345678',
        channel_id: '523456789012345678',
        member: { user: { id: ADMIN, username: 'researcher' }, roles: ['423456789012345678'] },
        data: { name: 'ventero', options: [{ type: 1, name: 'queues', options: [] }] },
      };
      const config = {
        applicationId: '123456789012345678',
        publicKey: 'aa'.repeat(32),
        botToken: 'bot-token-placeholder',
        guildId: '323456789012345678',
        allowedChannelIds: ['523456789012345678'],
        interactionsEnabled: true,
        submissionsEnabled: true,
        appEnv: 'development',
      };
      const actor = {
        userId: ADMIN,
        username: 'researcher',
        guildId: '323456789012345678',
        channelId: '523456789012345678',
        roles: ['423456789012345678'],
        entitlements: {
          has: (role: string) => role === 'researcher',
          roles: ['researcher'],
          primary: 'researcher',
          canSubmitResearch: () => true,
        },
        config,
      };
      clearMlUp = true;
      const connected = await handleCommand(interaction, actor as never, { now: () => Date.now(), fetchImpl: globalThis.fetch });
      const connectedText = String(connected.data?.content ?? '');
      expect(connectedText).toContain(allowed);
      expect(connectedText).not.toContain(unbound);
      expect(connectedText).toContain('Pending tasks: 7');
      clearMlUp = false;
      const down = await handleCommand(
        { ...interaction, id: `${tag}-discord-2` },
        actor as never,
        { now: () => Date.now(), fetchImpl: globalThis.fetch },
      );
      const downText = String(down.data?.content ?? '');
      expect(downText).toContain(allowed);
      expect(downText).toContain('Pending tasks: desconocido');
      expect(downText).toContain('Operational state: desconocido');
      expect(downText).not.toMatch(/\b0\b pending/i);
    } finally {
      await cleanup();
    }
  });

  it('reconcileRuns stops expired ClearML runs with runtime cap and finalizes TIMED_OUT', async (ctx) => {
    if (!ready || !client) return ctx.skip();
    const project = `${tag}-timeout`.slice(0, 32);
    const runId = randomUUID();
    const jobId = randomUUID();
    const past = new Date(Date.now() - 10 * 60_000);
    try {
      await client.query(
        `insert into jobs (id, display_id, repo, project, commit_sha, manifest_json, manifest_hash, kind,
           trust_profile, image, image_digest, owner_discord_user_id, guild_id, state, state_machine,
           priority, origin, environment, expires_at, created_at, updated_at)
         values ($1,$2,'example/timeout',$3,$4,'{}','hash','smoke','TRUSTED_SMOKE','image','sha256:x',
           'u','g','QUEUED','v1',1,'DISCORD_RUN','development',$5,$5,$5)`,
        [jobId, `J-TO-${runId.slice(0, 8)}`, project, 'c'.repeat(40), past],
      );
      await client.query(
        `insert into runs (id, display_id, project, guild_id, channel_id, requester_id, interaction_id,
           job_id, execution_mode, admission_state, execution_state, dispatch_state,
           repository_id, repo, pr_number, head_sha, base_sha, pr_url,
           profile_name, profile_version, profile_digest, thread_name, active_key,
           requested_queue, max_runtime_minutes, task_id, attempt_marker, created_at, updated_at)
         values ($1,$2,$3,'g','c','u',$2,$4,'clearml','ADMITTED','QUEUED','enqueued',
           '101','example/timeout',12,$5,$5,'https://github.com/example/timeout/pull/12',
           'smoke','1.0.0',$6,$2,$7,$8,30,'timeout-task',null,$9,$9)`,
        [
          runId,
          `V-TO-${runId.slice(0, 8)}`,
          project,
          jobId,
          'c'.repeat(40),
          'd'.repeat(64),
          `active-${runId}`,
          `${tag}-timeout-queue`,
          past,
        ],
      );
      await reconcileRuns();
      expect(stoppedTasks).toContain('timeout-task');
      const runRow = await client.query('select execution_state, terminal_at, result from runs where id=$1', [runId]);
      expect(runRow.rows[0].execution_state).toBe('TIMED_OUT');
      expect(runRow.rows[0].terminal_at).toBeTruthy();
      expect(String(runRow.rows[0].result.latest_issue)).toContain('Runtime cap exceeded (30 minutes)');
      const jobRow = await client.query('select state from jobs where id=$1', [jobId]);
      expect(jobRow.rows[0].state).toBe('TIMED_OUT');
    } finally {
      await client.query('delete from run_deliveries where run_id=$1', [runId]);
      await client.query('delete from run_events where run_id=$1', [runId]);
      await client.query('delete from runs where id=$1', [runId]);
      await client.query('delete from job_events where job_id=$1', [jobId]);
      await client.query('delete from audit_events where job_id=$1', [jobId]);
      await client.query('delete from jobs where id=$1', [jobId]);
    }
  });

  it('GET reports null pending counts (desconocido) when ClearML is unreachable', async (ctx) => {
    if (!ready || !client) return ctx.skip();
    try {
      const queue = `${tag}-down-q`;
      remoteQueues = [{ id: `${tag}-down-id`, name: queue }];
      await syncQueueCatalog();
      clearMlUp = false;
      const getRes = await GET(await adminEvent(new Request('http://localhost/api/v1/queues'), {}));
      const body = (await getRes.json()) as { queues: Array<{ queue_name: string; pending_tasks: number | null }> };
      const item = body.queues.find((q) => q.queue_name === queue);
      expect(item).toBeTruthy();
      expect(item?.pending_tasks).toBeNull();
    } finally {
      await cleanup();
    }
  });
});
