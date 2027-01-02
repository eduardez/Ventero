/**
 * File: tests/oauth-flow.test.ts
 * Purpose: Offline proof for Discord OAuth2 flow: state is single-use, PKCE is
 *          sent, multi-role entitlements are preserved on the principal, and
 *          guild non-members, unknown roles and token failures fail closed.
 * Backlinks: src/lib/server/auth/discord.ts, src/routes/api/v1/auth/+server.ts,
 *            src/routes/api/v1/auth/callback/+server.ts
 * Last: 2027-01-01
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  beginDiscordOAuth,
  completeDiscordOAuth,
  DiscordOAuthError,
} from '$lib/server/auth/discord';

const env = {
  DISCORD_CLIENT_ID: '123456789012345678',
  DISCORD_CLIENT_SECRET: 'secret-placeholder',
  DISCORD_GUILD_ID: '223456789012345678',
  DISCORD_OAUTH_REDIRECT_URI: 'http://localhost:5173/api/v1/auth/callback',
  DISCORD_ROLE_ADMIN: '323456789012345678',
  DISCORD_ROLE_RESEARCHER: '423456789012345678',
  VENTERO_ADMIN_DISCORD_IDS: '1338577173702770708,2338577173702770708',
};

const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of Object.keys(env)) {
    saved[key] = process.env[key];
    process.env[key] = env[key as keyof typeof env];
  }
});
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function fakeDiscord(
  opts: { roles?: string[]; memberStatus?: number; token?: boolean; userId?: string } = {},
) {
  const calls: string[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith('/oauth2/token')) {
      if (opts.token === false) return new Response('{}', { status: 400 });
      const body = new URLSearchParams(String(init?.body ?? ''));
      expect(body.get('code_verifier')).toBeTruthy();
      expect(body.get('grant_type')).toBe('authorization_code');
      return Response.json({ access_token: 'tok' });
    }
    if (url.endsWith('/users/@me')) {
      return Response.json({ id: opts.userId ?? '111111111111111111', username: 'tester' });
    }
    if (url.includes('/guilds/')) {
      const status = opts.memberStatus ?? 200;
      if (status !== 200) return new Response('{}', { status });
      return Response.json({ roles: opts.roles ?? [] });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  return { impl, calls };
}

describe('Discord OAuth2 flow', () => {
  it('builds an authorize URL with state and PKCE and rejects replay/unknown state', async () => {
    const { url, state } = beginDiscordOAuth();
    expect(url).toContain('code_challenge_method=S256');
    expect(url).toContain(`state=${state}`);
    const { impl } = fakeDiscord({ roles: [env.DISCORD_ROLE_RESEARCHER] });
    await completeDiscordOAuth('code', state, { fetchImpl: impl });
    await expect(completeDiscordOAuth('code', state, { fetchImpl: impl })).rejects.toThrow(DiscordOAuthError);
    await expect(completeDiscordOAuth('code', 'unknown-state', { fetchImpl: impl })).rejects.toMatchObject({ status: 400 });
  });

  it('grants dashboard admin only for allowlisted OAuth user IDs (string precision)', async () => {
    for (const id of ['1338577173702770708', '2338577173702770708']) {
      const { state } = beginDiscordOAuth();
      const { impl, calls } = fakeDiscord({
        userId: id,
        roles: [env.DISCORD_ROLE_RESEARCHER, env.DISCORD_ROLE_ADMIN, '111111111111111111'],
      });
      const principal = await completeDiscordOAuth('code', state, { fetchImpl: impl });
      expect(principal.userId).toBe(id);
      expect(principal.role).toBe('admin');
      expect(principal.roles).toEqual(['admin']);
      expect(principal.roleIds).toEqual([env.DISCORD_ROLE_RESEARCHER, env.DISCORD_ROLE_ADMIN, '111111111111111111']);
      expect(principal.guildId).toBe(env.DISCORD_GUILD_ID);
      expect(calls).toHaveLength(3);
    }
  });

  it('does not grant dashboard admin to guild DISCORD_ROLE_ADMIN holders outside the allowlist', async () => {
    // Nearest unlisted snowflake (differs in final digit) must not match.
    const { state } = beginDiscordOAuth();
    const { impl } = fakeDiscord({
      userId: '1338577173702770709',
      roles: [env.DISCORD_ROLE_RESEARCHER, env.DISCORD_ROLE_ADMIN],
    });
    const principal = await completeDiscordOAuth('code', state, { fetchImpl: impl });
    expect(principal.role).toBe('outsider');
    expect(principal.roles).toEqual([]);
    expect(principal.roleIds).toContain(env.DISCORD_ROLE_ADMIN);
  });

  it('maps unlisted users (even with guild roles) to outsider and denies non-members', async () => {
    const first = beginDiscordOAuth();
    const unmapped = await completeDiscordOAuth('code', first.state, {
      fetchImpl: fakeDiscord({ roles: ['111111111111111111'] }).impl,
    });
    expect(unmapped.role).toBe('outsider');
    expect(unmapped.roles).toEqual([]);

    const second = beginDiscordOAuth();
    await expect(
      completeDiscordOAuth('code', second.state, { fetchImpl: fakeDiscord({ memberStatus: 404 }).impl }),
    ).rejects.toMatchObject({ status: 403 });

    const third = beginDiscordOAuth();
    await expect(
      completeDiscordOAuth('code', third.state, { fetchImpl: fakeDiscord({ token: false }).impl }),
    ).rejects.toMatchObject({ status: 502 });
  });
});
