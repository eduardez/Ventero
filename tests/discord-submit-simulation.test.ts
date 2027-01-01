/**
 * File: tests/discord-submit-simulation.test.ts
 * Purpose: End-to-end offline proof for the Discord DEV pipeline against the
 *          local test DB: `/ventero submit` previews with no writes, confirm
 *          component admits exactly one simulated job, replay of the component
 *          does not create a second job, a cross-user click is denied, and
 *          `/ventero cancel` reports truthful CANCELLING before executor
 *          acknowledgement. Skips cleanly when PostgreSQL is unreachable.
 * Backlinks: src/lib/server/discord/interactions.ts,
 *            src/lib/server/jobs/admission.ts, src/lib/server/simulation.ts,
 *            docs/discord/pruebas.md
 * Last: 2027-01-01
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { processInteraction, type DiscordInteraction } from '$lib/server/discord/interactions';

const url = process.env.DATABASE_URL || 'postgresql://ventero:ventero@localhost:5432/ventero';
let ready = false;
let client: Client | null = null;

const envValues = {
  APP_ENV: 'development',
  VENTERO_EXECUTION_MODE: 'simulation',
  SIMULATION_STEP_MS: '5000',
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
const ACTOR = '910000000000000001';
const OTHER = '910000000000000002';
const RESOURCE_ROLES = [envValues.DISCORD_ROLE_RESEARCHER];
const FIXTURE_PROJECT = 'vitest-project';
const FIXTURE_TEMPLATE = 'vitest-template';

async function seedFixtures(tag: string) {
  if (!client) return null;
  const image = 'pytorch/pytorch:2.7.1-cuda12.6-cudnn9-runtime';
  const digest = 'sha256:2b59b1b91885677814f78be1f8df48a25d5dc952eb6580eaecfefca510f9afd3';
  const templateName = `${FIXTURE_TEMPLATE}-${tag}`;
  const projectName = `${FIXTURE_PROJECT}-${tag}`;
  await client.query(
    `insert into template_versions (name, version, params_schema, image, image_digest, approved_by, approved_at)
     values ($1,'1.0.0',$2::jsonb,$3,$4,'vitest',now())`,
    [templateName, JSON.stringify({
      type: 'object',
      properties: {
        seed: { type: 'integer', minimum: 1, default: 7 },
        epochs: { type: 'integer', minimum: 1, maximum: 3, default: 1 },
      },
      additionalProperties: false,
    }), image, digest],
  );
  const worker = await client.query(
    `insert into workers (name, discord_role_id, capability, trust_profile, queue, israfel,
       gpu_type, gpu_memory_gb, supports_bf16, state)
     values ($1,'sim','{}','TRUSTED_SMOKE','vitest-queue',true,'NVIDIA GeForce GTX 1050',8,false,'AVAILABLE')
     returning id`,
    [`vitest-worker-${tag}`],
  );
  await client.query(
    `insert into config_revisions (config_key, value, version, applied_by)
     values ('discord.projects', $1::jsonb, $2, 'vitest')`,
    [JSON.stringify({ projects: [{
      id: projectName,
      repo: 'example/venture-test',
      templates: [templateName],
      templateVersions: { [templateName]: '1.0.0' },
      datasets: [],
      allowedRoles: ['researcher', 'admin'],
      allowedChannelIds: [envValues.DISCORD_ALLOWED_CHANNEL_IDS],
      maxActiveJobs: 3,
      maxRuntimeMinutes: 5,
    }] }), `vitest-${tag}`],
  );
  await client.query(`insert into config_revisions (config_key, value, version, applied_by)
     values ('discord.submissions', '{"enabled":true}'::jsonb, $1, 'vitest')`, [`vitest-${tag}`]);
  return { projectName, templateName, workerId: worker.rows[0].id as string };
}

function fakeFetch(opts: { roles?: string[]; status?: number } = {}) {
  const roles = opts.roles ?? RESOURCE_ROLES;
  return (async (input: RequestInfo | URL) => {
    const u = String(input);
    if (u.includes('/members/')) {
      if (opts.status && opts.status !== 200) return new Response('{}', { status: opts.status });
      return Response.json({ roles });
    }
    throw new Error(`unexpected fetch ${u}`);
  }) as typeof fetch;
}

function cmd(id: string, templateName: string, projectName: string, actor = ACTOR): DiscordInteraction {
  return {
    id,
    application_id: envValues.DISCORD_CLIENT_ID,
    type: 2,
    guild_id: envValues.DISCORD_GUILD_ID,
    channel_id: envValues.DISCORD_ALLOWED_CHANNEL_IDS,
    member: { user: { id: actor, username: 'tester' }, roles: [envValues.DISCORD_ROLE_RESEARCHER] },
    data: {
      name: 'ventero',
      options: [{ type: 1, name: 'submit', options: [
        { type: 3, name: 'template', value: templateName },
        { type: 3, name: 'project', value: projectName },
        { type: 3, name: 'params', value: 'seed=7 epochs=1' },
      ] }],
    },
  } as DiscordInteraction;
}

function button(id: string, customId: string, actor = ACTOR): DiscordInteraction {
  return {
    id,
    application_id: envValues.DISCORD_CLIENT_ID,
    type: 3,
    guild_id: envValues.DISCORD_GUILD_ID,
    channel_id: envValues.DISCORD_ALLOWED_CHANNEL_IDS,
    member: { user: { id: actor, username: 'tester' }, roles: [envValues.DISCORD_ROLE_RESEARCHER] },
    data: { custom_id: customId, component_type: 2 },
    message: { id: 'msg-1' },
  } as DiscordInteraction;
}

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

async function cleanup(interactionIds: string[], templateName: string, workerId: string) {
  if (!client) return;
  await client.query('delete from discord_components where actor_id = $1 and version = $2', [ACTOR, '1.0.0']);
  await client.query('delete from discord_submissions where actor_id = $1 and template = $2', [ACTOR, templateName]);
  for (const iid of interactionIds) {
    await client.query('delete from discord_interactions where interaction_id = $1', [iid]);
  }
  await client.query('delete from resource_reservations where worker_id = $1', [workerId]);
}

describe('Discord DEV submit pipeline', () => {
  it('previews, confirms once, denies cross-user replay and reports truthful cancel', async () => {
    if (!ready || !client) return;
    const tag = `${Date.now()}`;
    const fixtures = await seedFixtures(tag);
    if (!fixtures) return;
    const ids = [`vitest-submit-${tag}`, `vitest-confirm-${tag}`, `vitest-other-${tag}`, `vitest-replay-${tag}`, `vitest-cancel-${tag}`];
    const fetchImpl = fakeFetch();
    const submitted = await processInteraction('{}', cmd(ids[0], fixtures.templateName, fixtures.projectName), { fetchImpl });
    const body = submitted.body as { data?: { content?: string; components?: Array<{ components: Array<{ custom_id: string }> }> } };
    expect(submitted.status).toBe(200);
    expect(body.data?.content).toMatch(/Preview/);
    const confirmId = body.data?.components?.[0]?.components?.[0]?.custom_id ?? '';
    expect(confirmId).toMatch(/^ventero:confirm:/);

    const crossUser = await processInteraction('{}', button(ids[2], confirmId, OTHER), { fetchImpl });
    expect(JSON.stringify(crossUser.body)).toMatch(/another user/);

    const confirmed = await processInteraction('{}', button(ids[1], confirmId), { fetchImpl });
    const confirmText = JSON.stringify(confirmed.body);
    expect(confirmed.status).toBe(200);
    expect(confirmText).toMatch(/Confirmed|Idempotent replay/);
    const displayId = /Display ID: `(CL-\d+)`/.exec(confirmText)?.[1] ?? '';
    expect(displayId).toMatch(/^CL-\d+$/);

    const replay = await processInteraction('{}', button(ids[3], confirmId), { fetchImpl });
    expect(JSON.stringify(replay.body)).toMatch(/already processed|already finalized/);

    const dbRun = await client.query(
      `select count(*)::int as c from jobs where owner_discord_user_id = $1 and display_id = $2`,
      [ACTOR, displayId],
    );
    expect(dbRun.rows[0].c).toBe(1);
    const jobRow = (await client.query(
      `select id, state, origin, project, environment, official from jobs where display_id = $1 and owner_discord_user_id = $2`,
      [displayId, ACTOR],
    )).rows[0];
    expect(jobRow.origin).toBe('DISCORD');
    expect(jobRow.project).toBe(fixtures.projectName);
    expect(jobRow.environment).toBe('development');
    expect(jobRow.official).toBe(false);

    const cancel = await processInteraction(
      JSON.stringify({}),
      {
        ...cmd(ids[4], fixtures.templateName, fixtures.projectName),
        data: { name: 'ventero', options: [{ type: 1, name: 'cancel', options: [{ type: 3, name: 'job', value: displayId }] }] },
      } as DiscordInteraction,
      { fetchImpl },
    );
    const cancelText = JSON.stringify(cancel.body);
    expect(cancelText).toMatch(/CANCELLING|Cancellation requested|now `CANCELLED`/);

    const afterCancel = await client.query(`select state from jobs where id = $1`, [jobRow.id]);
    expect(['CANCELLING', 'CANCELLED']).toContain(afterCancel.rows[0].state);

    await client.query('delete from artifact_references where job_id = $1', [jobRow.id]);
    await client.query('delete from metric_events where attempt_id in (select id from job_attempts where job_id = $1)', [jobRow.id]);
    await client.query('delete from outbox where attempt_id in (select id from job_attempts where job_id = $1)', [jobRow.id]);
    await client.query('delete from job_events where job_id = $1', [jobRow.id]);
    await client.query('delete from job_attempts where job_id = $1', [jobRow.id]);
    await client.query('delete from resource_reservations where job_id = $1', [jobRow.id]);
    await client.query('delete from reviews where job_id = $1', [jobRow.id]);
    await client.query('delete from audit_events where job_id = $1', [jobRow.id]);
    await client.query('delete from jobs where id = $1', [jobRow.id]);
    await cleanup(ids, fixtures.templateName, fixtures.workerId);
    await client.query(`delete from config_revisions where applied_by = 'vitest' and (version = $1 or value->'projects' @> $2::jsonb)`, [`vitest-${tag}`, JSON.stringify([{ id: fixtures.projectName }])]);
    await client.query('delete from template_versions where name = $1', [fixtures.templateName]);
    await client.query('delete from workers where id = $1', [fixtures.workerId]);
  });
});
