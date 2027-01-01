/**
 * File: src/hooks.server.ts
 * Purpose: Request hook — resolves the in-memory session, enforces DB-backed
 *          principal suspension (fail-closed), and clears stale cookies.
 * Backlinks: src/lib/server/auth/session.ts, src/lib/server/auth/rbac.ts
 * Last: 2025-12-30
 */

import type { Handle, ServerInit } from '@sveltejs/kit/hooks';
import {
  SESSION_COOKIE,
  createSession,
  deleteSession,
  getSession,
} from '$lib/server/auth/session';
import { isPrincipalSuspended } from '$lib/server/auth/rbac';
import { DEV_ADMIN_PRINCIPAL, devAdminEnabled } from '$lib/server/auth/dev-admin';
import { assertSimulationAllowed, simulationModeEnabled } from '$lib/server/simulation-policy';
import { startSchedulerRuntime } from '$lib/server/scheduler/runtime';

const devSessionStore = globalThis as unknown as { __venteroDevAdminSessionId?: string };

export const handle: Handle = async ({ event, resolve }) => {
  const sessionId = event.cookies.get(SESSION_COOKIE);
  if (devAdminEnabled()) {
    let session = getSession(sessionId);
    if (!session && devSessionStore.__venteroDevAdminSessionId) {
      session = getSession(devSessionStore.__venteroDevAdminSessionId);
    }
    if (!session) {
      session = createSession(DEV_ADMIN_PRINCIPAL);
      devSessionStore.__venteroDevAdminSessionId = session.id;
    }
    if (sessionId !== session.id) {
      event.cookies.set(SESSION_COOKIE, session.id, {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: event.url.protocol === 'https:',
      });
    }
    event.locals.session = session;
    return resolve(event);
  }
  if (sessionId) {
    const session = getSession(sessionId);
    if (!session) {
      event.locals.session = null;
      event.cookies.delete(SESSION_COOKIE, { path: '/' });
    } else {
      try {
        if (await isPrincipalSuspended(session.userId)) {
          deleteSession(session.id);
          event.locals.session = null;
          event.cookies.delete(SESSION_COOKIE, { path: '/' });
        } else {
          event.locals.session = session;
        }
      } catch (err) {
        console.error('session suspension check failed', err);
        event.locals.session = null;
      }
    }
  }
  return resolve(event);
};

export const init: ServerInit = async () => {
  if (simulationModeEnabled()) assertSimulationAllowed();
  try {
    await startSchedulerRuntime();
  } catch (err) {
    console.warn('[scheduler] runtime not started (database unavailable?)', err);
  }
};
