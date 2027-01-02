/**
 * File: tests/logs-command-db.test.ts
 * Purpose: DB proof for `/ventero logs run:<id>`: requester sees sanitized log
 *          lines, another project's researcher is denied, cross-guild is
 *          denied, and the `lines` option is clamped to max 100. Uses the real
 *          handleCommand path with fake Discord transport; skips without PG.
 * Backlinks: src/lib/server/discord/interactions.ts,
 *            src/lib/server/logs/{read,sanitize}.ts
 */

import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '$lib/server/db';
import { handleCommand, type DiscordInteraction } from '$lib/server/discord/interactions';
import { clampLogLines, LOG_TAIL_MAX } from '$lib/server/logs/read';

async function dbReady(): Promise<boolean> {
  try {
    await db.$client.query('select 1');
    return true;
  } catch {
    return false;
  }
}

const envValues = {
  APP_ENV: 'development',
  DISCORD_INTERACTIONS_ENABLED: 'true',
  DISCORD_PUBLIC_KEY: 'aa'.repeat(32),
  DISCORD_BOT_TOKEN: 'bot-token-placeholder',
  DISCORD_CLIENT_ID: '123456789012345678',
  DISCORD_GUILD_ID: '223456789012345678',
  DISCORD_ALLOWED_CHANNEL_IDS: '523456789012345678',
  DISCORD_ROLE_ADMIN: '323456789012345678',
  DISCORD_ROLE_RESEARCHER: '423456789012345678',
} as const;
const savedEnv: Partial<Record<keyof typeof envValues, string | undefined>> = {};
const ACTOR = '910000000000000001';
const OTHER_ACTOR = '910000000000000002';
const OTHER_CHANNEL = '623456789012345678';

beforeEach(() => {
  for (const [key, value] of Object.entries(envValues)) {
    savedEnv[key as keyof typeof envValues] = process.env[key];
    process.env[key] = value;
  }
});
afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function seed(tag: string) {
  const runId = randomUUID();
  const at = new Date('2001-01-01T00:00:00Z');
  const project = `logs-project-${tag}`;
  await db.$client.query(
    `insert into runs (id, display_id, project, guild_id, channel_id, requester_id, interaction_id,
       execution_mode, admission_state, execution_state, repository_id, repo, pr_number,
       head_sha, base_sha, pr_url, profile_name, profile_version, profile_digest, thread_name,
       created_at, updated_at)
     values ($1,$2,$3,'223456789012345678','523456789012345678',$4,'vitest-logs-cmd',
       'simulation','ADMITTED','RUNNING','101','example/logs',1,repeat('a',40),repeat('b',40),
       'https://github.com/example/logs/pull/1','smoke','1.0.0',repeat('c',64),'vitest-logs',$5,$5)`,
    [runId, `V-LOGS-${tag}`, project, ACTOR, at],
  );
  await db.$client.query(
    `insert into run_events (run_id, seq, kind, detail, created_at)
     values ($1,1,'run.log',$2,$3)`,
    [
      runId,
      JSON.stringify({ lines: ['step 1 ok', 'Authorization: Bearer secret123456', '@everyone trained'], truncated: false }),
      at,
    ],
  );
  await db.$client.query(
    `insert into config_revisions (config_key, value, version, applied_by)
     values ('runs.projects', $1::jsonb, $2, 'vitest')`,
    [
      JSON.stringify({
        projects: [
          {
            id: project,
            guildId: envValues.DISCORD_GUILD_ID,
            channelId: envValues.DISCORD_ALLOWED_CHANNEL_IDS,
            project,
            repo: 'example/logs',
            repositoryId: '101',
            githubInstallationId: '55',
            approvedProfile: 'smoke',
            approvedProfileVersion: '1.0.0',
            budgetMinutes: 5,
            executionMode: 'simulation',
            allowedRoles: ['researcher', 'admin'],
            maxActiveRuns: 2,
          },
        ],
      }),
      `vitest-${tag}`,
    ],
  );
  return { runId, project, tag };
}

async function cleanup(ctx: { runId: string; tag: string }) {
  await db.$client.query('delete from run_deliveries where run_id=$1', [ctx.runId]);
  await db.$client.query('delete from run_events where run_id=$1', [ctx.runId]);
  await db.$client.query('delete from run_log_cursors where run_id=$1', [ctx.runId]);
  await db.$client.query('delete from runs where id=$1', [ctx.runId]);
  await db.$client.query('delete from config_revisions where applied_by=$1', [`vitest-${ctx.tag}`]);
}

function logsInteraction(runDisplay: string, userId: string, opts: { lines?: string; channelId?: string; guildId?: string } = {}): DiscordInteraction {
  const options: Array<{ name: string; type: number; value?: string }> = [
    { name: 'run', type: 3, value: runDisplay },
  ];
  if (opts.lines) options.push({ name: 'lines', type: 3, value: opts.lines });
  return {
    id: `vitest-logs-${randomUUID()}`,
    application_id: envValues.DISCORD_CLIENT_ID,
    type: 2,
    guild_id: opts.guildId ?? envValues.DISCORD_GUILD_ID,
    channel_id: opts.channelId ?? envValues.DISCORD_ALLOWED_CHANNEL_IDS,
    member: { user: { id: userId, username: 'tester' }, roles: [envValues.DISCORD_ROLE_RESEARCHER] },
    data: { name: 'ventero', options: [{ type: 1, name: 'logs', options }] },
  } as DiscordInteraction;
}

function actorFor(userId: string, channelId = envValues.DISCORD_ALLOWED_CHANNEL_IDS) {
  return {
    userId,
    username: 'tester',
    guildId: envValues.DISCORD_GUILD_ID,
    channelId,
    roles: [envValues.DISCORD_ROLE_RESEARCHER],
    entitlements: {
      roles: ['researcher'],
      primary: 'researcher',
      has: (r: string) => r === 'researcher',
      canSubmitResearch: () => true,
    },
    config: {} as never,
  } as never;
}

const deps = {
  now: () => Date.now(),
  fetchImpl: (async (input: RequestInfo | URL) => {
    const u = String(input);
    if (u.includes('/members/')) return Response.json({ roles: [envValues.DISCORD_ROLE_RESEARCHER] });
    throw new Error(`unexpected fetch ${u}`);
  }) as typeof fetch,
};

describe('/ventero logs run:<id>', () => {
  it('shows sanitized lines to the requester and clamps lines to 100', async (ctx) => {
    if (!(await dbReady())) return ctx.skip();
    const seeded = await seed(`${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    try {
      const interaction = logsInteraction(`V-LOGS-${seeded.tag}`, ACTOR, { lines: '500' });
      const res = await handleCommand(interaction, actorFor(ACTOR), deps);
      const content = String(res.data?.content ?? '');
      expect(content).toContain('step 1 ok');
      expect(content).toContain('Bearer [redacted]');
      expect(content).not.toContain('secret123456');
      expect(content).not.toContain('@everyone');
      expect(content).toContain('@\u200beveryone');
      expect(clampLogLines('500')).toBe(LOG_TAIL_MAX);
    } finally {
      await cleanup(seeded);
    }
  });

  it('denies a researcher from another project', async (ctx) => {
    if (!(await dbReady())) return ctx.skip();
    const seeded = await seed(`${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    try {
      // Other researcher standing in the bound channel of a DIFFERENT project sees nothing.
      const other = `other-${seeded.tag}`;
      await db.$client.query(
        `insert into config_revisions (config_key, value, version, applied_by)
         values ('runs.projects', $1::jsonb, $2, 'vitest')`,
        [
          JSON.stringify({
            projects: [
              {
                id: other,
                guildId: envValues.DISCORD_GUILD_ID,
                channelId: OTHER_CHANNEL,
                project: other,
                repo: 'example/other',
                repositoryId: '999',
                githubInstallationId: '55',
                approvedProfile: 'smoke',
                approvedProfileVersion: '1.0.0',
                budgetMinutes: 5,
                executionMode: 'simulation',
                allowedRoles: ['researcher'],
                maxActiveRuns: 2,
              },
            ],
          }),
          `vitest-${seeded.tag}-other`,
        ],
      );
      const interaction = logsInteraction(`V-LOGS-${seeded.tag}`, OTHER_ACTOR, { channelId: OTHER_CHANNEL });
      const res = await handleCommand(interaction, actorFor(OTHER_ACTOR, OTHER_CHANNEL), deps);
      const content = String(res.data?.content ?? '');
      expect(content).toMatch(/No such run for your project/);
      expect(content).not.toContain('step 1 ok');
      await db.$client.query('delete from config_revisions where applied_by=$1', [`vitest-${seeded.tag}-other`]);
    } finally {
      await cleanup(seeded);
    }
  });

  it('denies a user in a different guild', async (ctx) => {
    if (!(await dbReady())) return ctx.skip();
    const seeded = await seed(`${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    try {
      // A genuinely different guild: the run's guild_id never matches, so
      // visibleRun must fail closed before any project/role resolution.
      const foreignGuild = { ...actorFor(OTHER_ACTOR), guildId: '723456789012345678' };
      const interaction = logsInteraction(`V-LOGS-${seeded.tag}`, OTHER_ACTOR, { guildId: '723456789012345678' });
      const res = await handleCommand(interaction, foreignGuild, deps);
      expect(String(res.data?.content ?? '')).toMatch(/No such run for your project/);
    } finally {
      await cleanup(seeded);
    }
  });
});
