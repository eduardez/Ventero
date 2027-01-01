/**
 * File: src/routes/api/v1/auth/+server.ts
 * Purpose: Auth entry — Discord OAuth2 start. GET returns JSON when
 *          `format=json`, otherwise redirects to Discord.
 * Backlinks: src/lib/server/auth.ts, src/lib/server/auth/discord.ts
 * Last: 2025-12-30
 */

import { error, json, redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { beginDiscordOAuth, OAUTH_STATE_COOKIE } from '$lib/server/auth';

export const GET: RequestHandler = async (event) => {
  let started;
  try {
    started = beginDiscordOAuth();
  } catch (e) {
    const status = (e as { status?: number }).status ?? 503;
    throw error(status, e instanceof Error ? e.message : 'Discord OAuth2 unavailable');
  }
  event.cookies.set(OAUTH_STATE_COOKIE, started.state, {
    path: '/api/v1/auth',
    httpOnly: true,
    sameSite: 'lax',
    secure: event.url.protocol === 'https:',
    maxAge: 600,
  });
  if (event.url.searchParams.get('format') === 'json') {
    return json({ authorize_url: started.url });
  }
  throw redirect(302, started.url);
};

export const POST: RequestHandler = async () => {
  throw error(404, 'not found');
};

