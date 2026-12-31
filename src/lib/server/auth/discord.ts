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

const DISCORD_API_BASE = 'https://discord.com/api/v10';
const DISCORD_AUTH_URL = 'https://discord.com/oauth2/authorize';
const PENDING_TTL_MS = 10 * 60 * 1000;

export class DiscordOAuthError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'DiscordOAuthError';
  }
}

interface DiscordOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  guildId: string;
  roleMap: Record<string, Role>;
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

function getConfig(): DiscordOAuthConfig {
  const clientId = process.env.DISCORD_CLIENT_ID || '';
  const clientSecret = process.env.DISCORD_CLIENT_SECRET || '';
  const redirectUri =
    process.env.DISCORD_OAUTH_REDIRECT_URI || 'http://localhost:5173/api/v1/auth/callback';
  const guildId = process.env.DISCORD_GUILD_ID || '';
  if (!clientId || !clientSecret || !guildId) {
    throw new DiscordOAuthError('Discord OAuth2 is not configured', 503);
  }
  const roleMap: Record<string, Role> = {};
  const add = (env: string | undefined, role: Role) => {
    if (env) roleMap[env] = role;
  };
  add(process.env.DISCORD_ROLE_ADMIN, 'admin');
  add(process.env.DISCORD_ROLE_REVIEWER, 'reviewer');
  add(process.env.DISCORD_ROLE_RESEARCHER, 'researcher');
  return { clientId, clientSecret, redirectUri, guildId, roleMap };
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
  // Highest privilege wins when multiple mapped roles are present.
  const order: Role[] = ['admin', 'reviewer', 'researcher', 'outsider'];
  const mapped = new Set(roleIds.map((id) => roleMap[id]).filter((r): r is Role => !!r));
  for (const role of order) if (mapped.has(role)) return role;
  return 'outsider';
}

export function resolveDiscordRole(roleIds: string[]): Role {
  return mapRoles(roleIds, getConfig().roleMap);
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

  return {
    userId: user.id,
    username: user.username || user.id,
    role: mapRoles(roleIds, config.roleMap),
    guildId: config.guildId,
  };
}
