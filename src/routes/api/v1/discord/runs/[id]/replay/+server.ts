/**
 * File: src/routes/api/v1/discord/runs/[id]/replay/+server.ts
 * Purpose: Admin-only operator replay for one PR run: requeues all failed
 *          Discord/GitHub deliveries and releases an AMBIGUOUS dispatch hold
 *          only for explicit operator handling. Never starts compute itself.
 * Backlinks: src/lib/server/runs/delivery.ts, src/lib/server/runs/worker.ts,
 *            docs/discord/operacion.md
 * Last: 2027-01-01
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireCap } from '$lib/server/jobs/service';
import { requireAdminMfa, requireSameOrigin } from '$lib/server/auth/mfa';
import { lookupRun } from '$lib/server/runs/service';
import { replayRunDeliveries } from '$lib/server/runs/delivery';
import { recordAudit } from '$lib/server/audit/record';

export const POST: RequestHandler = async (event) => {
  const session = requireCap(event, 'config:write');
  requireSameOrigin(event);
  requireAdminMfa(event);
  const id = event.params.id ?? '';
  const run = await lookupRun(id);
  if (!run) return json({ error: 'run not found' }, { status: 404 });
  const requeued = await replayRunDeliveries(run.id);
  await recordAudit({
    event_type: 'run.delivery_replayed',
    user_id: session.userId,
    detail: { run: run.display_id, requeued },
  });
  return json({ run: run.display_id, requeued });
};
