/**
 * File: src/lib/server/discord/config.ts
 * Purpose: Strict Discord configuration parsing for DEV OAuth, bot REST and
 *          signed interactions. Validates decimal IDs, rejects duplicate role
 *          mappings, empty allowlists, unknown modes and mixed environments.
 * Backlinks: src/lib/server/auth/discord.ts, src/lib/server/discord/rest.ts,
 *            src/lib/server/discord/interactions.ts, scripts/discord/**
 * Last: 2027-01-01
 */

import { ROLES, type Role } from '$lib/schemas/domain';

export class DiscordConfigError extends Error {
  constructor(
    message: string,
    readonly code = 'discord_config_invalid',
    readonly status = 503,
  ) {
    super(message);
    this.name = 'DiscordConfigError';
  }
}

const DECIMAL_ID_RE = /^[0-9]{10,25}$/;
const HEX_KEY_RE = /^[0-9a-fA-F]{64}$/;

function isLocalOrPrivateDevHost(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1') {
    return true;
  }
  const parts = hostname.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

export function isDecimalId(value: unknown): value is string {
  return typeof value === 'string' && DECIMAL_ID_RE.test(value);
}

export function assertDecimalId(value: unknown, name: string): string {
  if (!isDecimalId(value)) {
    throw new DiscordConfigError(`${name} must be a decimal string ID`, 'discord_invalid_id', 422);
  }
  return value;
}

export function assertAppEnv(env: NodeJS.ProcessEnv = process.env): string {
  const appEnv = (env.APP_ENV ?? '').trim().toLowerCase();
  if (!appEnv) return 'development';
  if (appEnv !== 'development' && appEnv !== 'production') {
    throw new DiscordConfigError(`APP_ENV must be development or production (got ${appEnv})`);
  }
  return appEnv;
}

export function assertNoMixedEnvironment(env: NodeJS.ProcessEnv = process.env): void {
  const appEnv = assertAppEnv(env);
  if (appEnv === 'production' && (env.DISCORD_DEV_APPLICATION_ID || env.DISCORD_DEV_GUILD_ID)) {
    throw new DiscordConfigError('DEV Discord allowlist is forbidden when APP_ENV=production');
  }
}
export interface DiscordAdminAllowlist {
  /** Decimal string IDs, never coerced to JS numbers (snowflakes exceed 2^53). */
  ids: string[];
  has(userId: string): boolean;
}

/**
 * Dashboard admin allowlist (env-only, `VENTERO_ADMIN_DISCORD_IDS`).
 * Comma-separated decimal Discord snowflake IDs stored as strings. Unset or
 * blank means no dashboard admins (fail closed, no one is promoted). Empty
 * entries between commas, non-decimal entries and duplicates are rejected.
 */
export function discordAdminAllowlist(env: NodeJS.ProcessEnv = process.env): DiscordAdminAllowlist {
  const raw = env.VENTERO_ADMIN_DISCORD_IDS ?? '';
  if (!raw.trim()) return { ids: [], has: () => false };
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const id = part.trim();
    if (!id) {
      throw new DiscordConfigError(
        'VENTERO_ADMIN_DISCORD_IDS contains an empty entry',
        'discord_admin_allowlist_invalid',
      );
    }
    if (!isDecimalId(id)) {
      throw new DiscordConfigError(
        'VENTERO_ADMIN_DISCORD_IDS must be comma-separated decimal string IDs',
        'discord_admin_allowlist_invalid',
      );
    }
    if (seen.has(id)) {
      throw new DiscordConfigError(
        'VENTERO_ADMIN_DISCORD_IDS contains a duplicate ID',
        'discord_admin_allowlist_duplicate',
      );
    }
    seen.add(id);
    ids.push(id);
  }
  return { ids, has: (userId: string) => typeof userId === 'string' && seen.has(userId) };
}

/** Boot-time validation of the env-only admin allowlist (fails closed). */
export function assertAdminAllowlistConfig(env: NodeJS.ProcessEnv = process.env): DiscordAdminAllowlist {
  return discordAdminAllowlist(env);
}

export interface DiscordOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  guildId: string;
  roleMap: Record<string, Role>;
}

function parseRoleMap(env: NodeJS.ProcessEnv): Record<string, Role> {
  const seen = new Map<string, Role>();
  const pairs: Array<[string, Role]> = [
    ['DISCORD_ROLE_ADMIN', 'admin'],
    ['DISCORD_ROLE_REVIEWER', 'reviewer'],
    ['DISCORD_ROLE_RESEARCHER', 'researcher'],
  ];
  for (const [envKey, role] of pairs) {
    const raw = (env[envKey] ?? '').trim();
    if (!raw) continue;
    if (!isDecimalId(raw)) throw new DiscordConfigError(`${envKey} must be a decimal string ID`);
    const existing = seen.get(raw);
    if (existing) {
      throw new DiscordConfigError(`Duplicate Discord role mapping for ${envKey}`, 'discord_duplicate_role');
    }
    seen.set(raw, role);
  }
  if (seen.size === 0) {
    throw new DiscordConfigError('No Discord role mappings configured', 'discord_role_map_empty');
  }
  return Object.fromEntries(seen);
}

export function discordOAuthConfig(env: NodeJS.ProcessEnv = process.env): DiscordOAuthConfig {
  assertNoMixedEnvironment(env);
  const appEnv = assertAppEnv(env);
  const clientId = (env.DISCORD_CLIENT_ID ?? '').trim();
  const clientSecret = (env.DISCORD_CLIENT_SECRET ?? '').trim();
  const guildId = (env.DISCORD_GUILD_ID ?? '').trim();
  const redirectUri = (env.DISCORD_OAUTH_REDIRECT_URI ?? '').trim() || 'http://localhost:5173/api/v1/auth/callback';
  if (!clientId || !clientSecret || !guildId) {
    throw new DiscordConfigError('Discord OAuth2 is not configured');
  }
  assertDecimalId(clientId, 'DISCORD_CLIENT_ID');
  assertDecimalId(guildId, 'DISCORD_GUILD_ID');
  let parsed: URL;
  try {
    parsed = new URL(redirectUri);
  } catch {
    throw new DiscordConfigError('DISCORD_OAUTH_REDIRECT_URI must be a valid URL');
  }
  const isLoopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]' || parsed.hostname === '::1';
  const isDevHttp = appEnv === 'development' && parsed.protocol === 'http:' && (isLoopback || isLocalOrPrivateDevHost(parsed.hostname));
  if (parsed.protocol !== 'https:' && !isDevHttp) {
    throw new DiscordConfigError('DISCORD_OAUTH_REDIRECT_URI must be HTTPS or local/private HTTP in development');
  }
  return { clientId, clientSecret, redirectUri, guildId, roleMap: parseRoleMap(env) };
}

export interface DiscordBotConfig {
  applicationId: string;
  publicKey: string;
  botToken: string;
  guildId: string;
  allowedChannelIds: string[];
  interactionsEnabled: boolean;
  submissionsEnabled: boolean;
  appEnv: string;
}

function parseBoolean(env: NodeJS.ProcessEnv, key: string): boolean {
  const raw = (env[key] ?? '').trim().toLowerCase();
  if (!raw) return false;
  if (['true', '1', 'yes', 'on'].includes(raw)) return true;
  if (['false', '0', 'no', 'off'].includes(raw)) return false;
  throw new DiscordConfigError(`${key} must be true or false`);
}

/** Parse the signed-interaction boundary config. Fails closed when disabled. */
export function discordBotConfig(env: NodeJS.ProcessEnv = process.env): DiscordBotConfig {
  assertNoMixedEnvironment(env);
  const appEnv = assertAppEnv(env);
  const applicationId = (env.DISCORD_CLIENT_ID ?? '').trim();
  const publicKey = (env.DISCORD_PUBLIC_KEY ?? '').trim();
  const botToken = (env.DISCORD_BOT_TOKEN ?? '').trim();
  const guildId = (env.DISCORD_GUILD_ID ?? '').trim();
  const channelsRaw = (env.DISCORD_ALLOWED_CHANNEL_IDS ?? '').trim();
  const interactionsEnabled = parseBoolean(env, 'DISCORD_INTERACTIONS_ENABLED');
  const submissionsEnabled = parseBoolean(env, 'DISCORD_SUBMISSIONS_ENABLED');
  if (!interactionsEnabled) {
    throw new DiscordConfigError('Discord interactions are disabled', 'discord_interactions_disabled', 404);
  }
  if (appEnv !== 'development') {
    throw new DiscordConfigError('Discord interactions are development-only until a pilot ADR is accepted', 'discord_interactions_dev_only', 404);
  }
  if (!HEX_KEY_RE.test(publicKey)) {
    throw new DiscordConfigError('DISCORD_PUBLIC_KEY must be 64 hex characters');
  }
  if (!botToken) throw new DiscordConfigError('DISCORD_BOT_TOKEN is required');
  assertDecimalId(applicationId, 'DISCORD_CLIENT_ID');
  assertDecimalId(guildId, 'DISCORD_GUILD_ID');
  if (!channelsRaw) {
    throw new DiscordConfigError('DISCORD_ALLOWED_CHANNEL_IDS is empty');
  }
  const channelIds = channelsRaw.split(',').map((v) => v.trim()).filter(Boolean);
  if (channelIds.length === 0) {
    throw new DiscordConfigError('DISCORD_ALLOWED_CHANNEL_IDS is empty');
  }
  for (const id of channelIds) assertDecimalId(id, 'DISCORD_ALLOWED_CHANNEL_IDS');
  return {
    applicationId,
    publicKey: publicKey.toLowerCase(),
    botToken,
    guildId,
    allowedChannelIds: channelIds,
    interactionsEnabled,
    submissionsEnabled,
    appEnv,
  };
}

/** Registration allowlist: explicit DEV application/guild target, independent of target args. */
export function discordRegistrationAllowlist(env: NodeJS.ProcessEnv = process.env): {
  applicationId: string;
  guildId: string;
} {
  assertNoMixedEnvironment(env);
  const appEnv = assertAppEnv(env);
  if (appEnv !== 'development') {
    throw new DiscordConfigError('Discord command registration is development-only', 'discord_registration_dev_only', 403);
  }
  const applicationId = (env.DISCORD_DEV_APPLICATION_ID ?? '').trim();
  const guildId = (env.DISCORD_DEV_GUILD_ID ?? '').trim();
  if (!applicationId || !guildId) {
    throw new DiscordConfigError('DISCORD_DEV_APPLICATION_ID and DISCORD_DEV_GUILD_ID are required');
  }
  assertDecimalId(applicationId, 'DISCORD_DEV_APPLICATION_ID');
  assertDecimalId(guildId, 'DISCORD_DEV_GUILD_ID');
  return { applicationId, guildId };
}

export interface DiscordEntitlements {
  roleIds: string[];
  roles: Role[];
  primary: Role;
  has(capabilityRole: Role): boolean;
  canSubmitResearch(): boolean;
}

const ROLE_ORDER: Role[] = ['admin', 'reviewer', 'researcher', 'outsider'];

/** Resolve every mapped entitlement, never only the highest role. */
export function resolveEntitlements(
  roleIds: readonly string[],
  roleMap: Record<string, Role>,
): DiscordEntitlements {
  const uniqueRoleIds = [...new Set(roleIds.filter((id) => typeof id === 'string'))];
  const mapped = new Set<Role>();
  for (const id of uniqueRoleIds) {
    const role = roleMap[id];
    if (role) mapped.add(role);
  }
  const roles = ROLES.filter((r) => mapped.has(r));
  const primary = ROLE_ORDER.find((r) => mapped.has(r)) ?? 'outsider';
  return {
    roleIds: uniqueRoleIds,
    roles,
    primary,
    has: (capabilityRole: Role) => mapped.has(capabilityRole),
    canSubmitResearch: () => mapped.has('researcher'),
  };
}
