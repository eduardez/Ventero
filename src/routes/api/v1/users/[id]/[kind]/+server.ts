/**
 * File: src/routes/api/v1/users/[id]/[kind]/+server.ts
 * Purpose: Local principal suspension/restoration. Suspension blocks job
 *          submissions and sign-in; audit history is retained.
 * Backlinks: src/lib/db/schema.ts (principals), src/lib/server/audit/record.ts
 * Last: 2025-12-30
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { principals } from '$lib/db/schema';
import { requireCap } from '$lib/server/jobs/service';
import { deleteSessionsForUser } from '$lib/server/auth';
import { recordAudit } from '$lib/server/audit/record';

export const POST: RequestHandler = async (event) => {
  const session = requireCap(event, 'users:manage');
  const kind = event.params.kind;
  if (kind !== 'suspend' && kind !== 'restore') {
    throw error(404, `unknown action: ${kind}`);
  }
  const id = event.params.id;
  if (!id || id.length > 128) throw error(422, 'invalid principal id');

  const [row] = await db
    .select()
    .from(principals)
    .where(eq(principals.discord_user_id, id))
    .limit(1);
  if (!row) throw error(404, 'principal not found');
  if (row.discord_user_id === session.userId && kind === 'suspend') {
    throw error(409, 'cannot suspend the acting principal');
  }

  const now = new Date();
  const [updated] = await db
    .update(principals)
    .set({ suspended_at: kind === 'suspend' ? now : null, updated_at: now })
    .where(eq(principals.discord_user_id, id))
    .returning();

  const revoked = kind === 'suspend' ? deleteSessionsForUser(id) : 0;

  await recordAudit({
    event_type: `user.${kind}`,
    user_id: session.userId,
    detail: { discord_user_id: id, role: updated.role, revoked_sessions: revoked },
  });

  return json({
    user: {
      discord_user_id: updated.discord_user_id,
      role: updated.role,
      suspended: updated.suspended_at !== null,
      suspended_at: updated.suspended_at ? updated.suspended_at.toISOString() : null,
    },
  });
};
