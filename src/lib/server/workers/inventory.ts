/**
 * File: src/lib/server/workers/inventory.ts
 * Purpose: Worker inventory — list workers from PostgreSQL and optionally reconcile
 *          with ClearML worker reports; filter by state, capability and trust profile.
 * Backlinks: src/lib/server/scheduler/policy.ts, src/lib/server/scheduler/queue.ts,
 *            src/lib/server/clearml/workers.ts, src/lib/db/schema.ts
 * Last: 2027-01-01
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
  name?: string | null;
  status?: string | null;
  tags?: string[];
  queues?: string[];
  last_activity?: string | null;
  last_activity_time?: string | null;
  last_report_time?: string | null;
  register_timeout?: number | null;
}

const CLEARML_STATE: Record<string, WorkerState> = {
  online: 'AVAILABLE',
  idle: 'AVAILABLE',
  busy: 'BUSY',
  executing: 'BUSY',
  offline: 'OFFLINE',
  stopped: 'OFFLINE',
};

const POLICY_STATES: Partial<Record<WorkerState, true>> = {
  PAUSED: true,
  QUARANTINED: true,
  PENDING_APPROVAL: true,
  DRAINING: true,
};
const DEFAULT_REGISTER_TIMEOUT_MS = 600_000;

function reportName(report: ClearmlWorkerReport): string {
  return report.name?.trim() || report.id;
}

function reportQueue(report: ClearmlWorkerReport): string {
  return report.queues?.map((queue) => queue.trim()).find(Boolean) || 'unknown';
}

function parseReportTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/** Resolve remote state from explicit status or last worker report within register_timeout. */
export function clearmlReportState(
  report: ClearmlWorkerReport,
  now: Date = new Date(),
): WorkerState | null {
  const status = (report.status ?? '').trim().toLowerCase();
  const mapped = CLEARML_STATE[status];
  if (mapped) return mapped;
  const timestamps = [report.last_report_time, report.last_activity_time, report.last_activity]
    .map(parseReportTime)
    .filter((value): value is number => value !== null);
  if (timestamps.length === 0) return null;
  const last = Math.max(...timestamps);
  const timeout =
    report.register_timeout && report.register_timeout > 0
      ? report.register_timeout * 1000
      : DEFAULT_REGISTER_TIMEOUT_MS;
  return now.getTime() - last <= timeout ? 'AVAILABLE' : 'OFFLINE';
}

function mergeExistingReport(worker: WorkerRecord, report: ClearmlWorkerReport, now: Date): WorkerRecord {
  // Link the remote identity even when no state change is needed.
  const linked: WorkerRecord = { ...worker, clearml_worker_id: report.id };
  if (POLICY_STATES[worker.state]) return linked;
  const state = clearmlReportState(report, now);
  if (!state || state === worker.state) return linked;
  return { ...linked, state };
}

function discoveredWorker(report: ClearmlWorkerReport, now: Date): WorkerRecord {
  // Remote-only workers are visible but not schedulable until explicitly approved.
  return normalizeWorker({
    worker_id: report.id,
    name: reportName(report),
    gpu_type: 'unknown',
    gpu_memory_gb: 0,
    supports_bf16: false,
    capability: [],
    trust_profile: 'QUARANTINED',
    queue: reportQueue(report),
    israfel: false,
    is_trusted_smoke: false,
    state: 'PENDING_APPROVAL',
    clearml_id: report.id,
    created_at: now,
  });
}

/**
 * Merge ClearML worker reports into the DB inventory. Pure: returns updated records,
 * never mutates or writes — persistence is the caller's job (discovery task).
 * DB rows stay authoritative for trust profile and capability; ClearML only refines state.
 * Remote-only workers become visible PENDING_APPROVAL placeholders with unknown hardware.
 */
export function mergeClearmlReports(
  inventory: readonly WorkerRecord[],
  reports: readonly ClearmlWorkerReport[],
  now: Date = new Date(),
): WorkerRecord[] {
  const byId = new Map(reports.map((report) => [report.id, report]));
  const byName = new Map(reports.map((report) => [reportName(report), report]));
  const matched = new Set<string>();
  const merged = inventory.map((worker) => {
    const report =
      (worker.clearml_worker_id && byId.get(worker.clearml_worker_id)) ||
      byName.get(worker.name) ||
      byId.get(worker.name);
    if (!report) return worker;
    matched.add(report.id);
    return mergeExistingReport(worker, report, now);
  });
  for (const report of reports) {
    if (matched.has(report.id)) continue;
    matched.add(report.id);
    merged.push(discoveredWorker(report, now));
  }
  return merged;
}

/** Persist ClearML worker discovery: insert remote-only workers and update links/state. */
export async function syncClearmlWorkers(
  reports: readonly ClearmlWorkerReport[],
  now: Date = new Date(),
): Promise<{ total: number; changed: number; inserted: number }> {
  const rows = await db
    .select({
      id: workers.id,
      name: workers.name,
      state: workers.state,
      clearml_id: workers.clearml_id,
    })
    .from(workers);
  const localByName = new Map(rows.map((worker) => [worker.name, worker]));
  const merged = mergeClearmlReports(await listWorkers(), reports, now);
  let changed = 0;
  let inserted = 0;

  for (const worker of merged) {
    const existing = localByName.get(worker.name);
    if (!existing) {
      const insertedRows = await db
        .insert(workers)
        .values({
          name: worker.name,
          discord_role_id: `clearml:${worker.clearml_worker_id ?? worker.name}`,
          capability: worker.capabilities,
          trust_profile: worker.trust_profile,
          queue: worker.queue,
          israfel: worker.israfel,
          gpu_type: worker.gpu_type,
          gpu_memory_gb: worker.gpu_memory_gb,
          supports_bf16: worker.supports_bf16,
          clearml_id: worker.clearml_worker_id,
          is_trusted_smoke: worker.is_trusted_smoke,
          state: worker.state,
        })
        .onConflictDoNothing()
        .returning({ id: workers.id });
      if (insertedRows.length > 0) inserted += 1;
      continue;
    }
    if (existing.state !== worker.state || existing.clearml_id !== worker.clearml_worker_id) {
      await db
        .update(workers)
        .set({
          state: worker.state,
          clearml_id: worker.clearml_worker_id ?? null,
          updated_at: now,
        })
        .where(eq(workers.id, existing.id));
      changed += 1;
    }
  }

  return { total: merged.length, changed, inserted };
}

/** List workers filtered by state/capability/trust. */
export async function listWorkersFiltered(filter: WorkerFilter = {}): Promise<WorkerRecord[]> {
  return filterWorkers(await listWorkers(), filter);
}

/** Schedulable workers only (AVAILABLE and not quarantined). */
export async function listSchedulableWorkers(): Promise<WorkerRecord[]> {
  return listWorkersFiltered({ schedulable: true });
}
