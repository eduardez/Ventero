/**
 * File: src/routes/api/v1/auth/callback/+server.ts
 * Purpose: Discord OAuth2 callback — exchange code, resolve guild role, upsert
 *          principal and issue session cookie.
 * Backlinks: src/lib/server/auth/discord.ts, src/lib/server/auth/session.ts
 * Last: 2027-01-01
 */

import { error, redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { principals } from '$lib/db/schema';
import {
  completeDiscordOAuth,
  DiscordOAuthError,
  OAUTH_STATE_COOKIE,
  createSession,
  serializeSessionCookie,
  safeEqual,
} from '$lib/server/auth';

export const GET: RequestHandler = async (event) => {
  const code = event.url.searchParams.get('code');
  const state = event.url.searchParams.get('state');
  const browserState = event.cookies.get(OAUTH_STATE_COOKIE);
  event.cookies.delete(OAUTH_STATE_COOKIE, { path: '/api/v1/auth' });
  if (!code || !state) throw error(400, 'missing code or state');
  if (!browserState || !safeEqual(browserState, state)) {
    throw error(400, 'OAuth state does not match this browser session');
  }

  let principal;
  try {
    principal = await completeDiscordOAuth(code, state);
  } catch (e) {
    if (e instanceof DiscordOAuthError) throw error(e.status >= 500 ? 502 : e.status, e.message);
    throw error(502, 'Discord OAuth2 failed');
  }

  const now = new Date();
  const [existing] = await db
    .select()
    .from(principals)
    .where(eq(principals.discord_user_id, principal.userId))
    .limit(1);
  if (existing?.suspended_at) throw error(403, 'principal is suspended');
  if (existing) {
    await db
      .update(principals)
      .set({ role: principal.role, role_snapshot: { ...principal }, updated_at: now })
      .where(eq(principals.discord_user_id, principal.userId));
  } else {
    await db.insert(principals).values({
      discord_user_id: principal.userId,
      role: principal.role,
      role_snapshot: { ...principal },
      created_at: now,
      updated_at: now,
    });
  }

  const session = createSession(principal);
  return new Response(null, {
    status: 302,
    headers: {
      location: '/overview',
      'set-cookie': serializeSessionCookie(session.id, {
        secure: event.url.protocol === 'https:',
      }),
    },
  });
};
