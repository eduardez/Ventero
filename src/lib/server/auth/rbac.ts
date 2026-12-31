/**
 * File: src/lib/server/auth/rbac.ts
 * Purpose: Capability-based authorization middleware built on ROLE_CAPABILITIES
 *          from the shared domain schema (fail-closed on missing session/role).
 * Backlinks: src/lib/server/auth/session.ts, src/lib/schemas/domain.ts,
 *            src/routes/api/**, src/hooks.server.ts
 * Last: 2025-12-30
 */

import { error } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import {
  ROLE_CAPABILITIES,
  type Capability,
  type Role,
} from '$lib/schemas/domain';
import { db } from '$lib/server/db';
import { principals } from '$lib/db/schema';
import { getSession, getSessionFromRequest, type Session } from './session';

export function capabilitiesForRole(role: Role): readonly Capability[] {
  return ROLE_CAPABILITIES[role] ?? [];
}

export function hasCapability(role: Role, capability: Capability): boolean {
  return capabilitiesForRole(role).includes(capability);
}

export interface AuthEvent {
  locals?: { session?: Session | null };
  cookies?: { get(name: string): string | undefined };
  request?: Request;
}

/** Resolve the authenticated session from event.locals or the session cookie. */
export function resolveSession(event: AuthEvent): Session | null {
  if (event.locals?.session) return event.locals.session;
  if (event.locals?.session === null) return null;
  if (event.cookies) return getSession(event.cookies.get('ventero_session'));
  if (event.request) return getSessionFromRequest(event.request);
  return null;
}

/**
 * SvelteKit middleware factory: ensures an authenticated session holding the
 * required capability, otherwise throws a 401/403 SvelteKit HttpError.
 * Returns the session for route handlers to use (e.g. ownership checks).
 */
export function requireCapability(capability: Capability) {
  return (event: AuthEvent): Session => {
    const session = resolveSession(event);
    if (!session) throw error(401, 'Authentication required');
    if (!hasCapability(session.role, capability)) {
      throw error(403, `Missing capability: ${capability}`);
    }
    return session;
  };
}

/** Non-throwing variant for hooks/load guards. */
export function checkCapability(event: AuthEvent, capability: Capability): Session | null {
  const session = resolveSession(event);
  if (!session || !hasCapability(session.role, capability)) return null;
  return session;
}

/** True when the principal exists and has been locally suspended. */
export async function isPrincipalSuspended(userId: string): Promise<boolean> {
  const [row] = await db
    .select({ suspended_at: principals.suspended_at })
    .from(principals)
    .where(eq(principals.discord_user_id, userId))
    .limit(1);
  return Boolean(row?.suspended_at);
}

/** Throw 403 when the principal is suspended. */
export async function assertNotSuspended(userId: string): Promise<void> {
  if (await isPrincipalSuspended(userId)) {
    throw error(403, 'principal is suspended');
  }
}
