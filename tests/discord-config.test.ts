/**
 * File: tests/discord-config.test.ts
 * Purpose: Offline proof for Discord boundary configuration and execution mode:
 *          decimal ID validation, role-map uniqueness/environment guards,
 *          DEV-only interaction and registration allowlists, multi-role
 *          entitlement preservation, production simulation refusal.
 * Backlinks: src/lib/server/discord/config.ts, src/lib/server/execution/mode.ts,
 *            src/lib/server/auth/discord.ts
 * Last: 2027-01-01
 */

import { describe, expect, it } from 'vitest';
import {
  DiscordConfigError,
  assertAdminAllowlistConfig,
  discordAdminAllowlist,
  discordBotConfig,
  discordOAuthConfig,
  discordRegistrationAllowlist,
  resolveEntitlements,
} from '$lib/server/discord/config';
import { executionMode, simulationEnabled } from '$lib/server/execution/mode';
import { resolveDashboardRole, resolveDiscordRole } from '$lib/server/auth/discord';

const baseOAuth = {
  DISCORD_CLIENT_ID: '123456789012345678',
  DISCORD_CLIENT_SECRET: 'secret-value',
  DISCORD_GUILD_ID: '223456789012345678',
  DISCORD_ROLE_ADMIN: '323456789012345678',
  DISCORD_ROLE_RESEARCHER: '423456789012345678',
};

describe('Discord OAuth config', () => {
  it('requires valid decimal IDs and a non-empty role map', () => {
    expect(discordOAuthConfig(baseOAuth).guildId).toBe('223456789012345678');
    expect(() => discordOAuthConfig({ ...baseOAuth, DISCORD_CLIENT_ID: 'abc' })).toThrow(DiscordConfigError);
    expect(() => discordOAuthConfig({ ...baseOAuth, DISCORD_ROLE_ADMIN: '', DISCORD_ROLE_RESEARCHER: '' })).toThrow(
      /No Discord role mappings/,
    );
  });

  it('rejects duplicate role IDs and non-local http redirects', () => {
    expect(() =>
      discordOAuthConfig({ ...baseOAuth, DISCORD_ROLE_REVIEWER: baseOAuth.DISCORD_ROLE_ADMIN }),
    ).toThrow(DiscordConfigError);
    expect(() =>
      discordOAuthConfig({ ...baseOAuth, DISCORD_OAUTH_REDIRECT_URI: 'http://example.com/cb' }),
    ).toThrow(/HTTPS or local\/private HTTP/);
    const devRedirect = 'http://100.118.73.36:5173/api/v1/auth/callback';
    expect(
      discordOAuthConfig({ ...baseOAuth, APP_ENV: 'development', DISCORD_OAUTH_REDIRECT_URI: devRedirect })
        .redirectUri,
    ).toBe(devRedirect);
    expect(() =>
      discordOAuthConfig({ ...baseOAuth, APP_ENV: 'production', DISCORD_OAUTH_REDIRECT_URI: devRedirect }),
    ).toThrow(/HTTPS or local\/private HTTP/);
  });

  it('preserves every mapped entitlement, chooses highest privilege as primary', () => {
    const ents = resolveEntitlements(
      ['423456789012345678', '323456789012345678', '999999999999999999', '423456789012345678'],
      { '323456789012345678': 'admin', '423456789012345678': 'researcher' },
    );
    expect(ents.primary).toBe('admin');
    expect(ents.roles).toEqual(['admin', 'researcher']);
    expect(ents.canSubmitResearch()).toBe(true);
    expect(ents.has('reviewer')).toBe(false);
    expect(ents.roleIds).toEqual(['423456789012345678', '323456789012345678', '999999999999999999']);
  });

  it('parses the env-only dashboard admin allowlist with exact string precision', () => {
    const list = discordAdminAllowlist({
      VENTERO_ADMIN_DISCORD_IDS: ' 1338577173702770708 , 1338577173702770709 ',
    });
    expect(list.ids).toEqual(['1338577173702770708', '1338577173702770709']);
    expect(list.has('1338577173702770708')).toBe(true);
    expect(list.has('1338577173702770709')).toBe(true);
    expect(list.has('1338577173702770710')).toBe(false);
    // Unset/blank fails closed: no dashboard admins.
    expect(discordAdminAllowlist({}).ids).toEqual([]);
    expect(assertAdminAllowlistConfig({ VENTERO_ADMIN_DISCORD_IDS: '' }).has('1338577173702770708')).toBe(false);
  });

  it('rejects invalid dashboard allowlist env (non-decimal, empty entries, duplicates)', () => {
    for (const bad of [
      'not-an-id',
      '1338577173702770708,',
      ',1338577173702770708',
      '1338577173702770708, ,1338577173702770709',
      '1338577173702770708,1338577173702770708',
      '13385771737027707080.0',
    ]) {
      expect(() => discordAdminAllowlist({ VENTERO_ADMIN_DISCORD_IDS: bad }), bad).toThrow(DiscordConfigError);
    }
  });

  it('resolves dashboard role from OAuth identity allowlist, never from guild roles', () => {
    const env = { VENTERO_ADMIN_DISCORD_IDS: '1338577173702770708' };
    expect(resolveDashboardRole('1338577173702770708', env)).toBe('admin');
    expect(resolveDashboardRole('1338577173702770709', env)).toBe('outsider');
    expect(resolveDashboardRole('1338577173702770708', {})).toBe('outsider');
    expect(resolveDashboardRole('123', env)).toBe('outsider');
  });

  it('maps unknown roles to outsider and resolves role from env', () => {
    expect(resolveEntitlements(['42'], {}).primary).toBe('outsider');
    const saved = { ...process.env };
    try {
      Object.assign(process.env, baseOAuth);
      expect(resolveDiscordRole([baseOAuth.DISCORD_ROLE_ADMIN])).toBe('admin');
      expect(resolveDiscordRole(['1'])).toBe('outsider');
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in saved)) delete process.env[key];
      }
      Object.assign(process.env, saved);
    }
  });
});

describe('Discord bot / interactions config', () => {
  const enabled = {
    APP_ENV: 'development',
    DISCORD_INTERACTIONS_ENABLED: 'true',
    DISCORD_PUBLIC_KEY: 'aa'.repeat(32),
    DISCORD_BOT_TOKEN: 'bot-token-placeholder',
    DISCORD_CLIENT_ID: '123456789012345678',
    DISCORD_GUILD_ID: '223456789012345678',
    DISCORD_ALLOWED_CHANNEL_IDS: '523456789012345678,623456789012345678',
  };

  it('is disabled by default and fails closed when disabled', () => {
    expect(() => discordBotConfig({})).toThrow(/disabled/);
    expect(() => discordBotConfig({ ...enabled, DISCORD_INTERACTIONS_ENABLED: 'false' })).toThrow(/disabled/);
  });

  it('refuses non-development environments for interactions', () => {
    expect(() => discordBotConfig({ ...enabled, APP_ENV: 'production' })).toThrow(/development-only/);
  });

  it('validates public key, channel IDs and application/guild IDs', () => {
    expect(discordBotConfig(enabled).allowedChannelIds).toEqual(['523456789012345678', '623456789012345678']);
    expect(() => discordBotConfig({ ...enabled, DISCORD_PUBLIC_KEY: 'not-hex' })).toThrow(/64 hex/);
    expect(() => discordBotConfig({ ...enabled, DISCORD_ALLOWED_CHANNEL_IDS: '' })).toThrow(/ALLOWED_CHANNEL_IDS/);
    expect(() => discordBotConfig({ ...enabled, DISCORD_ALLOWED_CHANNEL_IDS: 'abc' })).toThrow(DiscordConfigError);
  });
});

describe('registration allowlist', () => {
  it('is DEV-only and explicit', () => {
    expect(
      discordRegistrationAllowlist({
        APP_ENV: 'development',
        DISCORD_DEV_APPLICATION_ID: '123456789012345678',
        DISCORD_DEV_GUILD_ID: '223456789012345678',
      }),
    ).toEqual({ applicationId: '123456789012345678', guildId: '223456789012345678' });
    expect(() =>
      discordRegistrationAllowlist({
        APP_ENV: 'production',
        DISCORD_DEV_APPLICATION_ID: '123456789012345678',
        DISCORD_DEV_GUILD_ID: '223456789012345678',
      }),
    ).toThrow(/forbidden when APP_ENV=production/);
    expect(() => discordRegistrationAllowlist({ APP_ENV: 'development' })).toThrow(/required/);
  });
});

describe('execution mode policy', () => {
  it('defaults to clearml and refuses simulation in production', () => {
    expect(executionMode({})).toBe('clearml');
    expect(simulationEnabled({})).toBe(false);
    expect(() => executionMode({ VENTERO_EXECUTION_MODE: 'simulation', APP_ENV: 'production' })).toThrow(
      /forbidden when APP_ENV=production/,
    );
    expect(() => executionMode({ SIMULATION_MODE: 'true', NODE_ENV: 'production' })).toThrow(
      /forbidden when NODE_ENV=production/,
    );
    expect(executionMode({ VENTERO_EXECUTION_MODE: 'simulation', APP_ENV: 'development' })).toBe('simulation');
    expect(simulationEnabled({ VENTERO_EXECUTION_MODE: 'simulation', APP_ENV: 'production' })).toBe(false);
    expect(() => executionMode({ VENTERO_EXECUTION_MODE: 'bogus' })).toThrow(/Unknown VENTERO_EXECUTION_MODE/);
  });
});
