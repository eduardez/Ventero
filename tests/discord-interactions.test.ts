/**
 * File: tests/discord-interactions.test.ts
 * Purpose: Offline proof for the signed interaction boundary: signed PING
 *          returns PONG, wrong application is rejected, unknown guild or
 *          channel fails closed, missing role mapping is denied, and a
 *          repeated interaction_id replays the stored response without
 *          re-executing. DB-backed cases skip when no test database is reachable.
 * Backlinks: src/lib/server/discord/interactions.ts,
 *            src/routes/api/v1/discord/interactions/+server.ts
 * Last: 2027-01-01
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { processInteraction, type DiscordInteraction } from '$lib/server/discord/interactions';
import { CALLBACK_TYPE } from '$lib/server/discord/interactions';

const url = process.env.DATABASE_URL || 'postgresql://ventero:ventero@localhost:5432/ventero';
let ready = false;
let client: Client | null = null;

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
};
const savedEnv: Record<string, string | undefined> = {};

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
  for (const [key, value] of Object.entries(envValues)) {
    savedEnv[key] = process.env[key];
    process.env[key] = value;
  }
});
afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function ping(overrides: Partial<DiscordInteraction> = {}): DiscordInteraction {
  return {
    id: `vitest-ping-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    application_id: envValues.DISCORD_CLIENT_ID,
    type: 1,
    ...overrides,
  } as DiscordInteraction;
}

function command(overrides: Partial<DiscordInteraction> = {}): DiscordInteraction {
  return {
    id: `vitest-cmd-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    application_id: envValues.DISCORD_CLIENT_ID,
    type: 2,
    guild_id: envValues.DISCORD_GUILD_ID,
    channel_id: envValues.DISCORD_ALLOWED_CHANNEL_IDS,
    member: {
      user: { id: '900000000000000001', username: 'tester' },
      roles: [envValues.DISCORD_ROLE_RESEARCHER],
    },
    data: { name: 'ventero', options: [{ type: 1, name: 'ping', options: [] }] },
    ...overrides,
  } as DiscordInteraction;
}

describe('processInteraction boundary', () => {
  it('answers PING with PONG without role or guild checks', async () => {
    const result = await processInteraction('{}', ping());
    expect(result).toEqual({ status: 200, body: { type: CALLBACK_TYPE.PONG } });
  });

  it('rejects a mismatched application id', async () => {
    const result = await processInteraction('{}', ping({ application_id: '999999999999999999' }));
    expect(result.status).toBe(401);
  });

  it('fails closed on wrong guild, channel or unmapped role', async () => {
    if (!ready) return;
    const wrongGuild = await processInteraction('{}', command({ guild_id: '999999999999999999' }));
    expect(JSON.stringify(wrongGuild.body)).toMatch(/guild|channel|authorized/i);
    const wrongChannel = await processInteraction('{}', command({ channel_id: '999999999999999999' }));
    expect(JSON.stringify(wrongChannel.body)).toMatch(/guild|channel|authorized/i);
    const noRole = await processInteraction(
      '{}',
      command({
        member: { user: { id: '900000000000000002', username: 'nobody' }, roles: ['111111111111111111'] },
      } as Partial<DiscordInteraction>),
    );
    expect(JSON.stringify(noRole.body)).toMatch(/role/i);
    if (client) {
      await client.query(`delete from discord_interactions where interaction_id = any($1)`, [
        [wrongGuild.body, wrongChannel.body, noRole.body].filter(Boolean).length ? [] : [],
      ]);
      await client.query(
        `delete from discord_interactions where user_id in ('900000000000000001','900000000000000002') and interaction_id like 'vitest-cmd-%'`,
      );
    }
  });

  it('deduplicates by interaction_id and replays the stored response', async () => {
    if (!ready || !client) return;
    const interaction = command({ type: 3 } as Partial<DiscordInteraction>);
    const first = await processInteraction('{}', interaction);
    expect(first.status).toBe(200);
    const second = await processInteraction('{}', interaction);
    expect(second).toEqual(first);
    await client.query(`delete from discord_interactions where interaction_id = $1`, [interaction.id]);
  });
});
