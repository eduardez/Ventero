/**
 * File: src/routes/api/v1/auth/whoami/+server.ts
 * Purpose: Current session principal for the dashboard shell.
 * Backlinks: src/lib/server/auth/rbac.ts
 * Last: 2025-12-30
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { resolveSession } from '$lib/server/auth';

export const GET: RequestHandler = async (event) => {
  const session = resolveSession(event);
  if (!session) throw error(401, 'Authentication required');
  return json({
    user: {
      userId: session.userId,
      username: session.username,
      role: session.role,
      guildId: session.guildId,
    },
  });
};
