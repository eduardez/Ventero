#!/usr/bin/env bun
/**
 * File: scripts/discord/doctor.ts
 * Purpose: Offline-first DEV readiness doctor for Discord configuration.
 *          Checks env shape, IDs, role mappings, simulation mode, DEV allowlist
 *          and prints actionable fixes without contacting Discord or echoing
 *          secrets. `--live` additionally performs a bot identity lookup.
 * Backlinks: src/lib/server/discord/config.ts, src/lib/server/discord/rest.ts,
 *            docs/discord/instalacion-dev.md
 * Last: 2027-01-01
 */

import {
  DiscordConfigError,
  discordBotConfig,
  discordOAuthConfig,
  discordRegistrationAllowlist,
} from '../../src/lib/server/discord/config.ts';
import { executionMode } from '../../src/lib/server/execution/mode.ts';
import { devAdminEnabled } from '../../src/lib/server/auth/dev-admin.ts';
import { fetchApplicationIdentity } from '../../src/lib/server/discord/rest.ts';

function check(name: string, fn: () => string): { id: string; ok: boolean; detail: string } {
  try {
    return { id: name, ok: true, detail: fn() };
  } catch (e) {
    if (e instanceof DiscordConfigError) return { id: name, ok: false, detail: e.message };
    return { id: name, ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

const checks = [
  check('oauth', () => {
    const c = discordOAuthConfig();
    return `client ${c.clientId.slice(0, 4)}… guild ${c.guildId.slice(0, 4)}… roles ${Object.keys(c.roleMap).length}`;
  }),
  check('bot_interactions', () => {
    const c = discordBotConfig();
    return `interactions enabled; channels ${c.allowedChannelIds.length}; submissions_env=${c.submissionsEnabled}`;
  }),
  check('registration_allowlist', () => {
    const a = discordRegistrationAllowlist();
    return `app ${a.applicationId.slice(0, 4)}… guild ${a.guildId.slice(0, 4)}…`;
  }),
  check('execution_mode', () => `mode=${executionMode()}`),
  check('dev_auto_admin', () => {
    if (devAdminEnabled()) throw new Error('dev auto-admin active: OAuth env incomplete');
    return 'OAuth configured; dev auto-admin off';
  }),
];

const live = process.argv.includes('--live');
let identity: unknown = null;
if (live) {
  try {
    const token = process.env.DISCORD_BOT_TOKEN?.trim();
    if (!token) throw new Error('DISCORD_BOT_TOKEN missing');
    identity = await fetchApplicationIdentity(token);
  } catch (e) {
    identity = { error: e instanceof Error ? e.message : String(e) };
  }
}

const ready = checks.every((c) => c.ok);
console.log(JSON.stringify({ ready, checks, live_identity: identity }, null, 2));
if (!ready) process.exitCode = 1;
