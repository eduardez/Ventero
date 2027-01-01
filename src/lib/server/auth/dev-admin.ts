/**
 * File: src/lib/server/auth/dev-admin.ts
 * Purpose: Development fallback — when Discord OAuth credentials are not configured,
 *          assume development and resolve a full-admin session so the console is usable.
 * Backlinks: src/hooks.server.ts, src/routes/login/+page.server.ts
 */

import type { Principal } from './session';

export const DEV_ADMIN_PRINCIPAL: Principal = {
  userId: 'dev-admin',
  username: 'dev-admin',
  role: 'admin',
  guildId: 'dev',
};

export function discordConfigured(): boolean {
  return ['DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET', 'DISCORD_GUILD_ID'].every((key) =>
    Boolean(process.env[key]?.trim()),
  );
}

/** Auto-admin when Discord credentials are absent (assume development). Configured deployments keep OAuth fail-closed. */
export function devAdminEnabled(): boolean {
  return !discordConfigured();
}
