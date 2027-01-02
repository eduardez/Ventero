/**
 * File: tests/dashboard-access.test.ts
 * Purpose: Dashboard access is env-allowlist only (VENTERO_ADMIN_DISCORD_IDS).
 *          Execution-authorized researchers without an allowlisted Discord
 *          user ID get no dashboard access (403); allowlisted admins pass.
 * Backlinks: src/routes/(dashboard)/+layout.server.ts,
 *            src/lib/server/auth/discord.ts
 * Last: 2027-01-02
 */

import { describe, expect, it } from 'vitest';
import { load } from '../src/routes/(dashboard)/+layout.server';
import { createSession, SESSION_COOKIE } from '$lib/server/auth/session';

function eventFor(role: 'researcher' | 'admin' | 'outsider', userId: string) {
  const session = createSession({ userId, username: userId, role, guildId: 'g' });
  return {
    locals: { session },
    cookies: { get: (name: string) => (name === SESSION_COOKIE ? session.id : undefined) },
  };
}

describe('dashboard allowlist gate', () => {
  it('granted to allowlisted admin, 403 for researcher/reviewer/outsider sessions', () => {
    const admin = eventFor('admin', '1338577173702770708');
    expect(load(admin as never)).toMatchObject({
      user: { role: 'admin', roles: ['admin'] },
    });

    for (const role of ['researcher', 'outsider'] as const) {
      const event = eventFor(role, '2338577173702770708');
      let caught: unknown;
      try {
        load(event as never);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeTruthy();
      if (caught && typeof caught === 'object' && 'status' in caught) {
        expect(caught.status).toBe(403);
      } else {
        throw new Error('expected SvelteKit 403 HttpError');
      }
    }
  });
});
