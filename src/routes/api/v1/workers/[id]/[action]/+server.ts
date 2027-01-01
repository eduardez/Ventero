/**
 * File: src/routes/api/v1/workers/[id]/[action]/+server.ts
 * Purpose: Gateway-side worker lifecycle controls — pause, resume, drain,
 *          quarantine, approve. Changes scheduling eligibility only; never runs
 *          host commands.
 * Backlinks: src/lib/db/schema.ts, src/lib/server/audit/record.ts
 * Last: 2025-12-30
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { eq, or } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { workers } from '$lib/db/schema';
import { requireCap } from '$lib/server/jobs/service';
import { recordAudit } from '$lib/server/audit/record';
import { canTransitionWorker, type WorkerState } from '$lib/schemas/domain';

const ACTIONS = ['pause', 'resume', 'drain', 'quarantine', 'approve'] as const;
type WorkerAction = (typeof ACTIONS)[number];

function targetState(action: WorkerAction, from: WorkerState): WorkerState {
  if (action === 'pause') return 'PAUSED';
  if (action === 'resume') return 'AVAILABLE';
  if (action === 'drain') return 'DRAINING';
  if (action === 'quarantine') return 'QUARANTINED';
  // Quarantined workers re-enter via PENDING_APPROVAL, then a second approve
  // moves them to AVAILABLE. Other pending states can be approved directly.
  return from === 'QUARANTINED' ? 'PENDING_APPROVAL' : 'AVAILABLE';
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export const POST: RequestHandler = async (event) => {
  const session = requireCap(event, 'workers:manage');
  const action = event.params.action as WorkerAction;
  if (!ACTIONS.includes(action)) throw error(404, `unknown worker action: ${event.params.action}`);

  const id = event.params.id;
  const [row] = await db
    .select()
    .from(workers)
    .where(
      isUuid(id)
        ? or(eq(workers.id, id), eq(workers.name, id))
        : eq(workers.name, id)
    )
    .limit(1);
  if (!row) throw error(404, 'worker not found');

  const from = row.state as WorkerState;
  const next = targetState(action, from);
  if (!canTransitionWorker(from, next)) {
    throw error(409, `cannot ${event.params.action} worker in state ${from}`);
  }

  const now = new Date();
  const patch: Record<string, unknown> = { state: next, updated_at: now };
  if (event.params.action === 'quarantine') patch.trust_profile = 'QUARANTINED';
  if (event.params.action === 'approve' && row.trust_profile === 'QUARANTINED') patch.trust_profile = 'REVIEWED_RESEARCH';

  const [updated] = await db.update(workers).set(patch).where(eq(workers.id, row.id)).returning();

  await recordAudit({
    event_type: `worker.${event.params.action}`,
    user_id: session.userId,
    worker_id: String(row.id),
    detail: { worker_id: String(row.id), worker_name: row.name, from_state: from, to_state: next },
  });

  return json({
    worker: {
      id: updated.id,
      worker_id: updated.id,
      name: updated.name,
      state: updated.state,
      trust_profile: updated.trust_profile,
      updated_at: updated.updated_at.toISOString(),
    },
  });
};
