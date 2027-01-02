/**
 * File: src/routes/api/v1/integrations/+server.ts
 * Purpose: Integration inventory with configured/not-configured status derived
 *          from environment variable presence only — never contacts providers
 *          and never echoes secret values.
 * Backlinks: src/lib/server/clearml/client.ts, src/lib/server/auth/discord.ts
 * Last: 2025-12-30
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireCap } from '$lib/server/jobs/service';

function configured(keys: string[]): boolean {
  return keys.every((k) => Boolean(process.env[k]?.trim()));
}

export const GET: RequestHandler = async (event) => {
  requireCap(event, 'config:read');

  const clearmlHost = process.env.CLEARML_API_HOST?.trim() || null;
  const clearml = configured([
    'CLEARML_API_HOST',
    'CLEARML_API_ACCESS_KEY',
    'CLEARML_API_SECRET_KEY',
  ]);
  const discord = configured(['DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET', 'DISCORD_GUILD_ID']);
  // Dashboard admin allowlist (VENTERO_ADMIN_DISCORD_IDS) is env/Secret-only and
  // parsed by src/lib/server/discord/config.ts: config.ts is env-only, so no
  // web route or settings field may write it. Only presence is reported.
  const github = configured(['GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY_PATH', 'GITHUB_APP_INSTALLATION_ID']);

  const integrations = [
    {
      id: 'clearml',
      name: 'ClearML',
      provider: 'clearml',
      description: 'Task execution backend and worker telemetry (REST API).',
      status: clearml ? 'configured' : 'not_configured',
      healthy: null,
      host: clearmlHost,
      last_checked_at: null,
    },
    {
      id: 'discord',
      name: 'Discord',
      provider: 'discord',
      description: 'OAuth2 identity, guild membership and role mapping.',
      status: discord ? 'configured' : 'not_configured',
      healthy: null,
      last_checked_at: null,
    },
    {
      id: 'github',
      name: 'GitHub',
      provider: 'github',
      description: 'Immutable source resolution and manifest retrieval.',
      status: github ? 'configured' : 'not_configured',
      healthy: null,
      last_checked_at: null,
    },
  ];

  return json({ integrations });
};
