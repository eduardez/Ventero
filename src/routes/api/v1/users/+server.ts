/**
 * File: src/routes/api/v1/users/+server.ts
 * Purpose: Principal directory — Discord identities, mapped roles and local
 *          suspension status (no secrets).
 * Backlinks: src/lib/db/schema.ts (principals)
 * Last: 2025-12-30
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { asc } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { principals } from '$lib/db/schema';
import { requireCap } from '$lib/server/jobs/service';

export const GET: RequestHandler = async (event) => {
  requireCap(event, 'users:read');
  const rows = await db.select().from(principals).orderBy(asc(principals.discord_user_id));

  const users = rows.map((r) => {
    const snapshot = (r.role_snapshot ?? {}) as Record<string, unknown>;
    return {
      discord_user_id: r.discord_user_id,
      id: r.discord_user_id,
      user_id: r.discord_user_id,
      username: typeof snapshot.username === 'string' ? snapshot.username : r.discord_user_id,
      role: r.role,
      suspended: r.suspended_at !== null,
      suspended_at: r.suspended_at ? r.suspended_at.toISOString() : null,
      quota: typeof snapshot.quota === 'string' ? snapshot.quota : 'default',
      created_at: r.created_at.toISOString(),
      updated_at: r.updated_at.toISOString(),
    };
  });

  return json({ users, principals: users });
};
