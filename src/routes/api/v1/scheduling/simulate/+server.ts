/**
 * File: src/routes/api/v1/scheduling/simulate/+server.ts
 * Purpose: Dry-run scheduling decision — same deterministic policy function as
 *          the scheduler, without reserving workers or creating tasks. Accepts
 *          either `{ job: {...} }` (wizard) or a flat request body.
 * Backlinks: src/lib/server/scheduler/policy.ts, src/lib/server/workers/inventory.ts
 * Last: 2025-12-30
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { z } from 'zod';
import { trustProfileSchema } from '$lib/schemas/domain';
import { hasCapability, resolveSession } from '$lib/server/auth';
import { selectWorkerForJob, getActiveReservationWorkerIds } from '$lib/server/scheduler/policy';
import { listWorkers } from '$lib/server/workers/inventory';

const jobSchema = z
  .object({
    job_id: z.string().optional(),
    owner_discord_id: z.string().optional(),
    owner_discord_user_id: z.string().optional(),
    needs_bf16: z.boolean().default(false),
    vram_gb_required: z.coerce.number().int().positive().default(1),
    trust_profile: trustProfileSchema.default('TRUSTED_SMOKE'),
    dataset: z.string().nullable().optional(),
    priority: z.number().int().optional(),
  })
  .loose();

const bodySchema = z
  .object({
    job: jobSchema.optional(),
  })
  .loose();

export const POST: RequestHandler = async (event) => {
  const session = resolveSession(event);
  if (!session) throw error(401, 'Authentication required');
  if (!hasCapability(session.role, 'jobs:read:own') && !hasCapability(session.role, 'jobs:launch:admin')) {
    throw error(403, 'Missing capability: jobs:read:own or jobs:launch:admin');
  }

  let raw: unknown;
  try {
    raw = await event.request.json();
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const outer = bodySchema.safeParse(raw ?? {});
  if (!outer.success) {
    throw error(422, `invalid body: ${outer.error.issues.map((i) => i.message).join('; ')}`);
  }
  const flat = jobSchema.safeParse(raw ?? {});
  const source = outer.data.job ?? (flat.success ? flat.data : {});
  const parsed = jobSchema.safeParse(source);
  if (!parsed.success) {
    throw error(422, `invalid job: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
  }
  const j = parsed.data;

  const request = {
    job_id: j.job_id ?? 'dry-run-job',
    owner_discord_id: j.owner_discord_id ?? j.owner_discord_user_id ?? session.userId,
    needs_bf16: j.needs_bf16,
    vram_gb_required: j.vram_gb_required,
    trust_profile: j.trust_profile,
    dataset: j.dataset ?? null,
    created_at: new Date(),
  };

  const [inventory, reserved, selection] = await Promise.all([
    listWorkers(),
    getActiveReservationWorkerIds(),
    selectWorkerForJob(request),
  ]);

  return json({
    dry_run: true,
    reserved: false,
    request,
    decision: {
      worker: selection.worker
        ? {
            worker_id: selection.worker.worker_id,
            name: selection.worker.name,
            gpu_type: selection.worker.gpu_type,
            gpu_memory_gb: selection.worker.gpu_memory_gb,
            trust_profile: selection.worker.trust_profile,
            queue: selection.worker.queue,
            state: selection.worker.state,
          }
        : null,
      reason: selection.reason,
      detail: selection.detail,
    },
    // Flat aliases used by the wizard preview.
    selected_worker: selection.worker?.worker_id ?? null,
    reason: selection.reason,
    detail: selection.detail,
    inventory_size: inventory.length,
    reserved_workers: [...reserved],
  });
};
