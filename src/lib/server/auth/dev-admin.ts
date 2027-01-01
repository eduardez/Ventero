/**
 * File: src/lib/server/auth/dev-admin.ts
 * Purpose: Development fallback — when Discord OAuth credentials are not configured
 *          in development, resolve a full-admin session so the console is usable.
 *          Production never activates this fallback.
 * Backlinks: src/hooks.server.ts, src/routes/login/+page.server.ts,
 *            src/routes/api/v1/discord/health/+server.ts
 * Last: 2027-01-01
 */

import type { Principal } from './session';

export const DEV_ADMIN_PRINCIPAL: Principal = {
  userId: 'dev-admin',
  username: 'dev-admin',
  role: 'admin',
  guildId: 'dev',
};

function isProduction(env: NodeJS.ProcessEnv): boolean {
  const appEnv = (env.APP_ENV ?? '').trim().toLowerCase();
  if (appEnv) return appEnv === 'production';
  return (env.NODE_ENV ?? '').trim().toLowerCase() === 'production';
}

export function discordConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET', 'DISCORD_GUILD_ID'].every((key) =>
    Boolean(env[key]?.trim()),
  );
}

/**
 * Auto-admin only in development when Discord credentials are absent.
 * Production always fails closed, even when OAuth is incomplete.
 */
export function devAdminEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !isProduction(env) && !discordConfigured(env);
}
