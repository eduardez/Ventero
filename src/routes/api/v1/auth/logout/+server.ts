/**
 * File: src/routes/api/v1/auth/logout/+server.ts
 * Purpose: Destroy the current session and clear the session cookie.
 * Backlinks: src/lib/server/auth/session.ts
 * Last: 2027-01-01
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
  deleteSession,
  resolveSession,
  serializeClearSessionCookie,
} from '$lib/server/auth';

export const POST: RequestHandler = async (event) => {
  const session = resolveSession(event);
  if (session) deleteSession(session.id);
  return json(
    { ok: true },
    { headers: { 'set-cookie': serializeClearSessionCookie(event.url.protocol === 'https:') } },
  );
};
