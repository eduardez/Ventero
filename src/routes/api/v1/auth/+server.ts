/**
 * File: src/routes/api/v1/auth/+server.ts
 * Purpose: Auth entry — Discord OAuth2 start. GET returns JSON when
 *          `format=json`, otherwise redirects to Discord.
 * Backlinks: src/lib/server/auth.ts, src/lib/server/auth/discord.ts
 * Last: 2025-12-30
 */

import { error, json, redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { beginDiscordOAuth } from '$lib/server/auth';

export const GET: RequestHandler = async (event) => {
  const { url } = beginDiscordOAuth();
  if (event.url.searchParams.get('format') === 'json') {
    return json({ authorize_url: url });
  }
  throw redirect(302, url);
};

export const POST: RequestHandler = async () => {
  throw error(404, 'not found');
};

