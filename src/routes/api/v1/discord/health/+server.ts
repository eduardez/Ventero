/**
 * File: src/routes/api/v1/discord/health/+server.ts
 * Purpose: Operator readiness snapshot for the Discord integration — config
 *          presence, interaction flags, DEV registration allowlist, submission
 *          switch and execution mode. Never echoes secrets.
 * Backlinks: src/lib/server/discord/config.ts, src/lib/server/discord/projects.ts,
 *            src/lib/server/auth/discord.ts, src/lib/server/auth/dev-admin.ts
 * Last: 2027-01-01
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireCap } from '$lib/server/jobs/service';
import { assertAppEnv, isDecimalId } from '$lib/server/discord/config';
import { devAdminEnabled } from '$lib/server/auth/dev-admin';
import { executionMode } from '$lib/server/execution/mode';
import { submissionsEnabled } from '$lib/server/discord/projects';

function present(key: string): boolean {
  return Boolean(process.env[key]?.trim());
}

export const GET: RequestHandler = async (event) => {
  requireCap(event, 'config:read');
  const env = process.env;
  let appEnv = 'development';
  try {
    appEnv = assertAppEnv(env);
  } catch {
    appEnv = 'invalid';
  }
  let mode = 'unknown';
  try {
    mode = executionMode(env);
  } catch {
    mode = 'invalid';
  }
  const oauthConfigured = present('DISCORD_CLIENT_ID') && present('DISCORD_CLIENT_SECRET') && present('DISCORD_GUILD_ID');
  const oauthValidIds = isDecimalId(env.DISCORD_CLIENT_ID) && isDecimalId(env.DISCORD_GUILD_ID);
  const interactionsEnabled = env.DISCORD_INTERACTIONS_ENABLED === 'true' || env.DISCORD_INTERACTIONS_ENABLED === '1';
  const submissionsEnv = env.DISCORD_SUBMISSIONS_ENABLED === 'true' || env.DISCORD_SUBMISSIONS_ENABLED === '1';
  const roleMapConfigured = present('DISCORD_ROLE_ADMIN') || present('DISCORD_ROLE_REVIEWER') || present('DISCORD_ROLE_RESEARCHER');
  const publicKeyValid = /^[0-9a-fA-F]{64}$/.test(env.DISCORD_PUBLIC_KEY ?? '');
  const registrationAllowlist = isDecimalId(env.DISCORD_DEV_APPLICATION_ID) && isDecimalId(env.DISCORD_DEV_GUILD_ID);

  const checks = [
    { id: 'app_env', ok: appEnv === 'development' || appEnv === 'production', detail: appEnv },
    { id: 'oauth_config', ok: oauthConfigured && oauthValidIds && roleMapConfigured, detail: oauthConfigured ? (oauthValidIds ? (roleMapConfigured ? 'valid' : 'missing role map') : 'invalid decimal IDs') : 'incomplete' },
    { id: 'dev_auto_admin_off', ok: !devAdminEnabled(), detail: devAdminEnabled() ? 'dev auto-admin active (no OAuth config)' : 'OAuth configured' },
    { id: 'execution_mode', ok: mode !== 'unknown' && mode !== 'invalid', detail: mode },
    { id: 'interactions_config', ok: !interactionsEnabled || (publicKeyValid && present('DISCORD_BOT_TOKEN') && present('DISCORD_ALLOWED_CHANNEL_IDS')), detail: interactionsEnabled ? (publicKeyValid ? 'public key valid' : 'public key invalid') : 'disabled' },
    { id: 'registration_allowlist', ok: appEnv !== 'development' || registrationAllowlist, detail: registrationAllowlist ? 'DEV allowlist configured' : 'not configured' },
    { id: 'non_production_simulation_only', ok: appEnv !== 'production' || mode !== 'simulation', detail: appEnv === 'production' && mode === 'simulation' ? 'FORBIDDEN' : 'ok' },
  ];
  let killSwitch = false;
  try {
    killSwitch = await submissionsEnabled(submissionsEnv);
  } catch {
    killSwitch = false;
  }
  const devReady = checks.every((c) => c.ok);
  return json({
    app_env: appEnv,
    execution_mode: mode,
    oauth: { configured: oauthConfigured, valid_ids: oauthValidIds, role_map: roleMapConfigured },
    interactions: { enabled: interactionsEnabled, public_key_valid: publicKeyValid, submissions_env: submissionsEnv, submissions_effective: killSwitch },
    registration: { dev_allowlist_configured: registrationAllowlist },
    checks,
    dev_ready: devReady,
    production_ready: false,
    production_note: 'Discord interactions are DEV-only until a pilot ADR is accepted; production remains disabled.',
  });
};
