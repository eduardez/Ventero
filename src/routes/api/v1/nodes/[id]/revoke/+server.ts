/**
 * File: src/routes/api/v1/nodes/[id]/revoke/+server.ts
 * Purpose: Admin revokes every active certificate of a node (worker id or
 *          name) — 401/403 on the node's next request, independent of Cloudflare.
 * Backlinks: src/lib/server/nodes/auth.ts, src/lib/db/schema.ts
 * Last: 2025-12-31
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { and, eq, isNull, or } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { nodeCredentials, workers } from '$lib/db/schema';
import { requireCap } from '$lib/server/jobs/service';
import { recordAudit } from '$lib/server/audit/record';

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export const POST: RequestHandler = async (event) => {
  const session = requireCap(event, 'workers:manage');
  const id = event.params.id;
  const [worker] = await db
    .select()
    .from(workers)
    .where(isUuid(id) ? or(eq(workers.id, id), eq(workers.name, id)) : eq(workers.name, id))
    .limit(1);
  if (!worker) throw error(404, 'node not found');

  const revoked = await db
    .update(nodeCredentials)
    .set({ revoked_at: new Date() })
    .where(and(eq(nodeCredentials.worker_id, worker.id), isNull(nodeCredentials.revoked_at)))
    .returning({ id: nodeCredentials.id, cert_fingerprint: nodeCredentials.cert_fingerprint });

  await recordAudit({
    event_type: 'node.certificate_revoked',
    user_id: session.userId,
    worker_id: worker.id,
    detail: { worker_id: worker.id, revoked: revoked.length },
  });
  return json({ worker_id: worker.id, revoked: revoked.length });
};
