/**
 * File: src/lib/server/scheduler/policy.ts
 * Purpose: Deterministic worker selection policy — compatibility -> security ->
 *          quota -> anti-monopoly -> smallest sufficient VRAM -> dataset cache ->
 *          worker age. Returns the chosen worker or an explicit rejection reason.
 *          Pure selection backs scheduling and the /scheduling/simulate preview.
 * Backlinks: src/lib/server/workers/inventory.ts, src/lib/server/workers/capabilities.ts,
 *            src/lib/schemas/domain.ts, src/lib/db/schema.ts
 * Last: 2025-12-30
 */

import { z } from 'zod';
import { and, gt, eq } from 'drizzle-orm';
import { canPlace, trustProfileSchema, type TrustProfile } from '$lib/schemas/domain';
import { db } from '$lib/server/db';
import { resourceReservations } from '$lib/db/schema';
import type { WorkerRecord } from '$lib/server/workers/capabilities';
import { listWorkers } from '$lib/server/workers/inventory';

export const REJECT_REASONS = [
  'ok',
  'no-compatible-worker',
  'worker-busy',
  'worker-offline',
  'worker-paused',
  'security-profile',
  'precision-unsupported',
  'vram-insufficient',
  'quota-exceeded',
  'anti-monopoly',
  'reservation-conflict',
] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];

export const schedulingRequestSchema = z.object({
  job_id: z.string(),
  owner_discord_id: z.string(),
  needs_bf16: z.boolean().default(false),
  vram_gb_required: z.number().int().positive(),
  trust_profile: trustProfileSchema.default('REVIEWED_RESEARCH'),
  dataset: z.string().nullable().optional(),
  created_at: z.coerce.date().optional(),
});
export type SchedulingRequest = z.infer<typeof schedulingRequestSchema>;

export interface Selection {
  worker: WorkerRecord | null;
  reason: RejectReason;
  detail: string;
}

export interface SelectionOptions {
  /** Workers currently reserved by active reservations. */
  reserved_worker_ids?: ReadonlySet<string> | readonly string[];
  /** worker_id -> owner currently holding an active worker (anti-monopoly). */
  owner_active_workers?: ReadonlyMap<string, string> | Record<string, string>;
  /** worker_id -> cached dataset label. */
  dataset_cache?: ReadonlyMap<string, string> | Record<string, string>;
  /** Max workers one owner may hold concurrently. */
  anti_monopoly_limit?: number;
  /** Quota gate evaluated before placement. */
  quota?: { active_jobs: number; max_active_jobs: number };
}

const HIGH_TRUST: ReadonlySet<TrustProfile> = new Set([
  'REVIEWED_RESEARCH',
  'DEDICATED_SECURE',
]);

function asMap<V>(
  value: ReadonlyMap<string, V> | Record<string, V> | undefined,
): ReadonlyMap<string, V> {
  if (!value) return new Map();
  return value instanceof Map ? value : new Map(Object.entries(value));
}

/** Pure deterministic selection — no I/O. */
export function selectWorker(
  request: SchedulingRequest,
  inventory: readonly WorkerRecord[],
  options: SelectionOptions = {},
): Selection {
  const reserved = new Set(options.reserved_worker_ids ?? []);
  const datasetCache = asMap(options.dataset_cache);
  const ownerActive = asMap(options.owner_active_workers);
  const antiMonopolyLimit = options.anti_monopoly_limit ?? 1;

  // Quota gate precedes placement (cheapest check, owner-scoped).
  if (options.quota && options.quota.active_jobs >= options.quota.max_active_jobs) {
    return {
      worker: null,
      reason: 'quota-exceeded',
      detail: `owner holds ${options.quota.active_jobs}/${options.quota.max_active_jobs} active jobs`,
    };
  }

  const compatible: WorkerRecord[] = [];
  for (const w of inventory) {
    if (reserved.has(w.worker_id)) continue;
    // Compatibility: precision then VRAM.
    if (request.needs_bf16 && !w.supports_bf16) continue;
    if (w.vram_gb < request.vram_gb_required) continue;
    // Security: hard trust placement + mandatory isolation for high-trust jobs.
    if (!canPlace(request.trust_profile, w.trust_profile)) continue;
    if (HIGH_TRUST.has(request.trust_profile) && !w.security_checks['selinux_enforcing']) continue;
    compatible.push(w);
  }

  const available = compatible.filter((w) => w.state === 'AVAILABLE');

  if (available.length === 0) {
    // Explain the dominant cause using workers that otherwise satisfy the request.
    const securityCompatible = inventory.filter(
      (w) =>
        (!request.needs_bf16 || w.supports_bf16) &&
        w.vram_gb >= request.vram_gb_required &&
        canPlace(request.trust_profile, w.trust_profile),
    );

    if (
      request.needs_bf16 &&
      inventory.some((w) => !w.supports_bf16 && w.vram_gb >= request.vram_gb_required) &&
      !inventory.some((w) => w.supports_bf16 && w.vram_gb >= request.vram_gb_required)
    ) {
      return { worker: null, reason: 'precision-unsupported', detail: 'no worker with BF16' };
    }

    if (
      inventory.some((w) => w.vram_gb < request.vram_gb_required && canPlace(request.trust_profile, w.trust_profile)) &&
      !inventory.some((w) => w.vram_gb >= request.vram_gb_required && canPlace(request.trust_profile, w.trust_profile))
    ) {
      return { worker: null, reason: 'vram-insufficient', detail: `need ${request.vram_gb_required}GB` };
    }

    const stateGated = securityCompatible.filter(
      (w) => w.state === 'OFFLINE' || w.state === 'PAUSED',
    );
    if (stateGated.length > 0 && securityCompatible.length === stateGated.length) {
      const states = new Set(stateGated.map((w) => w.state));
      if (states.size === 1 && states.has('OFFLINE')) {
        return { worker: null, reason: 'worker-offline', detail: '' };
      }
      if (states.size === 1 && states.has('PAUSED')) {
        return { worker: null, reason: 'worker-paused', detail: '' };
      }
    }

    if (compatible.length > 0) {
      if (compatible.every((w) => w.state === 'BUSY')) {
        return { worker: null, reason: 'worker-busy', detail: '' };
      }
      return { worker: null, reason: 'worker-paused', detail: 'workers not AVAILABLE' };
    }

    const reservedOnly = inventory.some(
      (w) =>
        reserved.has(w.worker_id) &&
        w.state === 'AVAILABLE' &&
        (!request.needs_bf16 || w.supports_bf16) &&
        w.vram_gb >= request.vram_gb_required &&
        canPlace(request.trust_profile, w.trust_profile),
    );
    if (reservedOnly) {
      return { worker: null, reason: 'reservation-conflict', detail: 'all workers reserved' };
    }

    return {
      worker: null,
      reason: 'no-compatible-worker',
      detail: 'no worker passes state/trust/precision/VRAM',
    };
  }

  // Anti-monopoly: an owner cannot hold more than `limit` workers at once.
  const ownerHeld = available.filter(
    (w) => ownerActive.get(w.worker_id) === request.owner_discord_id,
  );
  const nonMonopoly = available.filter(
    (w) => ownerActive.get(w.worker_id) !== request.owner_discord_id,
  );
  if (nonMonopoly.length === 0 && (antiMonopolyLimit <= 0 || ownerHeld.length >= available.length)) {
    return {
      worker: null,
      reason: 'anti-monopoly',
      detail: `owner already holds ${ownerHeld.length} worker(s)`,
    };
  }

  // Deterministic order: smallest sufficient VRAM, dataset cache hit, oldest worker.
  const sorted = [...nonMonopoly].sort((a, b) => {
    if (a.vram_gb !== b.vram_gb) return a.vram_gb - b.vram_gb;
    const aHit = request.dataset && datasetCache.get(a.worker_id) === request.dataset;
    const bHit = request.dataset && datasetCache.get(b.worker_id) === request.dataset;
    if (aHit !== bHit) return aHit ? -1 : 1;
    const age =
      (a.created_at?.getTime() ?? Number.MAX_SAFE_INTEGER) -
      (b.created_at?.getTime() ?? Number.MAX_SAFE_INTEGER);
    if (age !== 0) return age;
    return a.worker_id.localeCompare(b.worker_id);
  });

  return { worker: sorted[0] ?? null, reason: 'ok', detail: '' };
}

/** Load active reservations (unexpired) as a worker_id set. */
export async function getActiveReservationWorkerIds(): Promise<Set<string>> {
  const rows = await db
    .select({ worker_id: resourceReservations.worker_id })
    .from(resourceReservations)
    .where(
      and(eq(resourceReservations.active, true), gt(resourceReservations.expires_at, new Date())),
    );
  return new Set(rows.map((r) => r.worker_id));
}

export interface SelectForJobOptions {
  reserved_worker_ids?: ReadonlySet<string>;
  owner_active_workers?: ReadonlyMap<string, string> | Record<string, string>;
  dataset_cache?: ReadonlyMap<string, string> | Record<string, string>;
  anti_monopoly_limit?: number;
  quota?: { active_jobs: number; max_active_jobs: number };
}

/** Load inventory + reservations from DB and run the deterministic policy. */
export async function selectWorkerForJob(
  request: SchedulingRequest,
  options: SelectForJobOptions = {},
): Promise<Selection> {
  const [inventory, reserved] = await Promise.all([
    listWorkers(),
    options.reserved_worker_ids
      ? Promise.resolve(new Set(options.reserved_worker_ids))
      : getActiveReservationWorkerIds(),
  ]);
  return selectWorker(request, inventory, { ...options, reserved_worker_ids: reserved });
}
