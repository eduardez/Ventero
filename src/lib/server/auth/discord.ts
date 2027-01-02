/**
 * File: src/lib/server/auth/discord.ts
 * Purpose: Discord OAuth2 Authorization Code flow with state and PKCE, token
 *          exchange against discord.com/api, guild membership and role mapping.
 * Backlinks: src/lib/server/auth/session.ts, src/routes/auth/**, src/hooks.server.ts
 * Last: 2025-12-30
 */

import { createHash, randomBytes } from 'node:crypto';
import { ROLES, type Role } from '$lib/schemas/domain';
import type { Principal } from './session';
import {
  DiscordConfigError,
  discordAdminAllowlist,
  discordOAuthConfig,
  isDecimalId,
  resolveEntitlements,
} from '$lib/server/discord/config';

const DISCORD_API_BASE = 'https://discord.com/api/v10';
const DISCORD_AUTH_URL = 'https://discord.com/oauth2/authorize';
const PENDING_TTL_MS = 10 * 60 * 1000;
export const OAUTH_STATE_COOKIE = 'ventero_oauth_state';

export class DiscordOAuthError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'DiscordOAuthError';
  }
}

interface PendingOAuth {
  codeVerifier: string;
  redirectUri: string;
  expiresAt: number;
}

const globalStore = globalThis as unknown as {
  __venteroPendingOAuth?: Map<string, PendingOAuth>;
};
const pending: Map<string, PendingOAuth> = (globalStore.__venteroPendingOAuth ??= new Map());

function getConfig() {
  try {
    return discordOAuthConfig();
  } catch (e) {
    if (e instanceof DiscordConfigError) throw new DiscordOAuthError(e.message, e.status);
    throw e;
  }
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64url');
}

function generatePkce(): { verifier: string; challenge: string } {
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

function prunePending(now = Date.now()): void {
  for (const [state, entry] of pending) {
    if (entry.expiresAt <= now) pending.delete(state);
  }
}

/** Start OAuth2: returns Discord authorize URL and stores state + PKCE verifier. */
export function beginDiscordOAuth(): {
  url: string;
  state: string;
  codeVerifier: string;
} {
  const config = getConfig();
  prunePending();
  const state = base64Url(randomBytes(24));
  const { verifier, challenge } = generatePkce();
  pending.set(state, {
    codeVerifier: verifier,
    redirectUri: config.redirectUri,
    expiresAt: Date.now() + PENDING_TTL_MS,
  });

  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: 'code',
    scope: 'identify guilds.members.read',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  return { url: `${DISCORD_AUTH_URL}?${params.toString()}`, state, codeVerifier: verifier };
}

function mapRoles(roleIds: string[], roleMap: Record<string, Role>): Role {
  // Highest privilege wins for the session role; every mapped entitlement is
  // preserved in `roles` on the principal.
  return resolveEntitlements(roleIds, roleMap).primary;
}

export function resolveDiscordRole(roleIds: string[]): Role {
  return mapRoles(roleIds, getConfig().roleMap);
}

/**
 * Dashboard role: `admin` iff the OAuth2-verified Discord user ID is in the
 * env-only allowlist; otherwise `outsider`. Discord guild roles (including
 * DISCORD_ROLE_ADMIN) never grant dashboard-admin on their own.
 */
export function resolveDashboardRole(userId: string, env: NodeJS.ProcessEnv = process.env): Role {
  if (!isDecimalId(userId)) return 'outsider';
  return discordAdminAllowlist(env).has(userId) ? 'admin' : 'outsider';
}

export interface CompleteOAuthOptions {
  fetchImpl?: typeof fetch;
}

/** Validate state and exchange authorization code for a principal. */
export async function completeDiscordOAuth(
  code: string,
  state: string,
  opts: CompleteOAuthOptions = {},
): Promise<Principal> {
  const config = getConfig();
  prunePending();
  const entry = pending.get(state);
  if (!entry) throw new DiscordOAuthError('Invalid or expired OAuth state', 400);
  pending.delete(state); // single-use

  const fetchImpl = opts.fetchImpl ?? fetch;

  const tokenRes = await fetchImpl(`${DISCORD_API_BASE}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      grant_type: 'authorization_code',
      code,
      redirect_uri: entry.redirectUri,
      code_verifier: entry.codeVerifier,
    }),
  });
  if (!tokenRes.ok) {
    throw new DiscordOAuthError(`Discord token exchange failed (${tokenRes.status})`, 502);
  }
  const token = (await tokenRes.json()) as { access_token?: string };
  if (!token.access_token) throw new DiscordOAuthError('Discord token response missing access_token', 502);

  const authHeaders = { Authorization: `Bearer ${token.access_token}` };

  const userRes = await fetchImpl(`${DISCORD_API_BASE}/users/@me`, { headers: authHeaders });
  if (!userRes.ok) throw new DiscordOAuthError(`Discord user fetch failed (${userRes.status})`, 502);
  const user = (await userRes.json()) as { id?: string; username?: string };
  if (!user.id) throw new DiscordOAuthError('Discord user response missing id', 502);

  const memberRes = await fetchImpl(
    `${DISCORD_API_BASE}/users/@me/guilds/${config.guildId}/member`,
    { headers: authHeaders },
  );
  if (memberRes.status === 404 || memberRes.status === 403) {
    throw new DiscordOAuthError('User is not a member of the required Discord guild', 403);
  }
  if (!memberRes.ok) {
    throw new DiscordOAuthError(`Discord guild member fetch failed (${memberRes.status})`, 502);
  }
  const member = (await memberRes.json()) as { roles?: string[] };
  const roleIds = Array.isArray(member.roles) ? member.roles : [];
  if (!ROLES.length) throw new DiscordOAuthError('No roles configured', 500);
  if (!isDecimalId(user.id)) throw new DiscordOAuthError('Discord user response has invalid id', 502);

  // Dashboard authority is the env allowlist only; guild role mapping stays
  // the execution-permission context resolved by Discord interactions.
  const dashboardRole: Role = resolveDashboardRole(user.id);
  return {
    userId: user.id,
    username: user.username || user.id,
    role: dashboardRole,
    roles: dashboardRole === 'admin' ? ['admin'] : [],
    roleIds,
    guildId: config.guildId,
  };
}
