/**
 * File: src/lib/server/workers/inventory.ts
 * Purpose: Worker inventory — list workers from PostgreSQL and optionally reconcile
 *          with ClearML worker reports; filter by state, capability and trust profile.
 * Backlinks: src/lib/server/scheduler/policy.ts, src/lib/server/scheduler/queue.ts,
 *            src/lib/server/clearml/workers.ts, src/lib/db/schema.ts
 * Last: 2025-12-30
 */

import { eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { workers } from '$lib/db/schema';
import type { TrustProfile, WorkerState } from '$lib/schemas/domain';
import { normalizeWorker, type RawWorker, type WorkerRecord } from './capabilities';

export type WorkerFilter = {
  state?: WorkerState | WorkerState[];
  capability?: string;
  trust_profile?: TrustProfile;
  queue?: string;
  /** Only AVAILABLE, non-quarantined workers (schedulable surface). */
  schedulable?: boolean;
  search?: string;
};

/** List all workers from the database, normalized to WorkerRecord. */
export async function listWorkers(): Promise<WorkerRecord[]> {
  const rows = await db.select().from(workers);
  return (rows as unknown as RawWorker[]).map(normalizeWorker);
}

/** Alias used by older callers. */
export const getWorkers = listWorkers;

export async function getWorker(workerId: string): Promise<WorkerRecord | null> {
  const all = await listWorkers();
  return all.find((w) => w.worker_id === workerId || w.name === workerId) ?? null;
}

/** Fetch one worker directly by its discord role id (current table identity). */
export async function getWorkerByRoleId(roleId: string): Promise<WorkerRecord | null> {
  const rows = await db.select().from(workers).where(eq(workers.discord_role_id, roleId)).limit(1);
  const row = rows[0];
  return row ? normalizeWorker(row as unknown as RawWorker) : null;
}

/** Filter a normalized inventory in memory (deterministic ordering by worker_id). */
export function filterWorkers(
  inventory: readonly WorkerRecord[],
  filter: WorkerFilter = {},
): WorkerRecord[] {
  const states = filter.state
    ? Array.isArray(filter.state)
      ? filter.state
      : [filter.state]
    : null;
  const needle = filter.search?.toLowerCase().trim();
  return inventory
    .filter((w) => {
      if (states && !states.includes(w.state)) return false;
      if (filter.capability) {
        const cap = filter.capability.toLowerCase();
        if (!w.capabilities.some((c) => c.toLowerCase() === cap)) return false;
      }
      if (filter.trust_profile && w.trust_profile !== filter.trust_profile) return false;
      if (filter.queue && w.queue !== filter.queue) return false;
      if (filter.schedulable && !(w.state === 'AVAILABLE' && w.trust_profile !== 'QUARANTINED')) {
        return false;
      }
      if (needle) {
        const hay = `${w.name} ${w.worker_id} ${w.gpu_type} ${w.queue}`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    })
    .sort((a, b) => a.worker_id.localeCompare(b.worker_id));
}

export interface ClearmlWorkerReport {
  id: string;
  name?: string;
  status?: string;
  tags?: string[];
}

const CLEARML_STATE: Record<string, WorkerState> = {
  online: 'AVAILABLE',
  idle: 'AVAILABLE',
  busy: 'BUSY',
  executing: 'BUSY',
  offline: 'OFFLINE',
  stopped: 'OFFLINE',
};

/**
 * Merge ClearML worker status into the DB inventory. Pure: returns updated records,
 * never mutates or writes — persistence is the caller's job (discovery task).
 * DB rows stay authoritative for trust profile and capability; ClearML only refines state.
 */
export function mergeClearmlReports(
  inventory: readonly WorkerRecord[],
  reports: readonly ClearmlWorkerReport[],
): WorkerRecord[] {
  const byId = new Map(reports.map((r) => [r.id, r]));
  return inventory.map((w) => {
    const report = (w.clearml_worker_id && byId.get(w.clearml_worker_id)) || byId.get(w.name);
    if (!report) return w;
    const status = (report.status ?? '').toLowerCase();
    const state = CLEARML_STATE[status];
    // Never override a Gateway-side policy state with a remote observation.
    if (!state || ['PAUSED', 'QUARANTINED', 'PENDING_APPROVAL', 'DRAINING'].includes(w.state)) {
      return { ...w, clearml_worker_id: w.clearml_worker_id ?? report.id };
    }
    return { ...w, state, clearml_worker_id: w.clearml_worker_id ?? report.id };
  });
}

/** List workers filtered by state/capability/trust. */
export async function listWorkersFiltered(filter: WorkerFilter = {}): Promise<WorkerRecord[]> {
  return filterWorkers(await listWorkers(), filter);
}

/** Schedulable workers only (AVAILABLE and not quarantined). */
export async function listSchedulableWorkers(): Promise<WorkerRecord[]> {
  return listWorkersFiltered({ schedulable: true });
}
