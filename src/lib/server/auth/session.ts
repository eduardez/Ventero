/**
 * File: src/lib/server/auth/session.ts
 * Purpose: Server-side session store (in-memory for dev), session cookie helpers
 * (HttpOnly, SameSite=Lax, Secure on HTTPS), and session lookup helpers.
 * Backlinks: src/lib/server/auth/discord.ts, src/lib/server/auth/rbac.ts,
 *            src/routes/auth/**, src/hooks.server.ts
 * Last: 2027-01-01
 */

import { randomBytes } from 'node:crypto';
import type { Role } from '$lib/schemas/domain';

export interface Principal {
  userId: string;
  username: string;
  role: Role;
  /** Every mapped entitlement, highest first. Absent for legacy dev sessions. */
  roles?: Role[];
  roleIds?: string[];
  guildId: string;
}

export interface Session extends Principal {
  id: string;
  issuedAt: number;
  expiresAt: number;
}

export const SESSION_COOKIE = 'ventero_session';
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

interface SessionStore {
  sessions: Map<string, Session>;
}

// Persist across Vite HMR reloads in dev; single-process store only.
const globalStore = globalThis as unknown as { __venteroSessions?: SessionStore };
const store: SessionStore = (globalStore.__venteroSessions ??= { sessions: new Map() });


export function createSession(principal: Principal, ttlMs = SESSION_TTL_MS): Session {
  const now = Date.now();
  const session: Session = {
    id: randomBytes(32).toString('base64url'),
    ...principal,
    issuedAt: now,
    expiresAt: now + ttlMs,
  };
  store.sessions.set(session.id, session);
  return session;
}

export function getSession(id: string | undefined | null): Session | null {
  if (!id) return null;
  const session = store.sessions.get(id);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    store.sessions.delete(id);
    return null;
  }
  return session;
}

export function deleteSession(id: string | undefined | null): void {
  if (id) store.sessions.delete(id);
}

/** Drop every session belonging to a principal (used on suspension). */
export function deleteSessionsForUser(userId: string): number {
  let removed = 0;
  for (const [id, session] of store.sessions) {
    if (session.userId === userId) {
      store.sessions.delete(id);
      removed += 1;
    }
  }
  return removed;
}

export function serializeSessionCookie(
  sessionId: string,
  opts: { ttlMs?: number; secure?: boolean } = {},
): string {
  const { ttlMs = SESSION_TTL_MS, secure = true } = opts;
  const maxAge = Math.floor(ttlMs / 1000);
  const secureFlag = secure ? '; Secure' : '';
  return `${SESSION_COOKIE}=${sessionId}; Path=/; HttpOnly; SameSite=Lax${secureFlag}; Max-Age=${maxAge}`;
}

export function serializeClearSessionCookie(secure = true): string {
  const secureFlag = secure ? '; Secure' : '';
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax${secureFlag}; Max-Age=0`;
}

export function readSessionCookieFromHeader(cookieHeader: string | null): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === SESSION_COOKIE) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return undefined;
}

/** Resolve session from a SvelteKit-style cookie jar or a Fetch Request. */
export function getSessionFromRequest(
  request: Request | { cookies: { get(name: string): string | undefined } },
): Session | null {
  const id =
    'cookies' in request
      ? request.cookies.get(SESSION_COOKIE)
      : readSessionCookieFromHeader(request.headers.get('cookie'));
  return getSession(id);
}
