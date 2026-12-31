/**
 * File: src/lib/server/workers/capabilities.ts
 * Purpose: Normalize worker rows (DB or ClearML) into typed capability records —
 *          GPU model, VRAM, BF16 support, trust profile, queue and security flags.
 * Backlinks: src/lib/server/workers/inventory.ts, src/lib/server/scheduler/policy.ts, src/lib/db/schema.ts
 * Last: 2025-12-30
 */

import {
  TRUST_PROFILES,
  WORKER_STATES,
  type TrustProfile,
  type WorkerState,
} from '$lib/schemas/domain';

/** Raw worker shape accepted from Drizzle rows (current schema or extended). */
export interface RawWorker {
  worker_id?: string | null;
  id?: string | null;
  discord_role_id?: string | null;
  name?: string | null;
  gpu_type?: string | null;
  gpu_memory_gb?: number | null;
  capability?: string[] | null;
  capabilities?: string[] | null;
  israfel?: boolean | null;
  is_trusted_smoke?: boolean | null;
  state?: string | null;
  trust_profile?: string | null;
  queue?: string | null;
  supports_bf16?: boolean | null;
  security_checks?: Record<string, boolean> | null;
  clearml_worker_id?: string | null;
  clearml_id?: string | null;
  created_at?: Date | string | null;
  last_seen?: Date | string | null;
}

export interface WorkerRecord {
  worker_id: string;
  name: string;
  gpu_type: string;
  gpu_memory_gb: number;
  /** VRAM in GiB — alias of gpu_memory_gb used by the scheduling policy. */
  vram_gb: number;
  supports_bf16: boolean;
  capabilities: string[];
  trust_profile: TrustProfile;
  queue: string;
  state: WorkerState;
  israfel: boolean;
  is_trusted_smoke: boolean;
  security_checks: Record<string, boolean>;
  clearml_worker_id: string | null;
  created_at: Date | null;
  last_seen: Date | null;
}

/** Models that support BF16 tensor ops (heuristic fallback when no capability tag exists). */
const BF16_MODEL_RE = /\b(rtx\s*(20|30|40|50)|a100|a6000|a40|h100|h200|l4|l40|b200|t4|v100)\b/i;

export function supportsBf16(gpuType: string, capabilities: string[]): boolean {
  if (capabilities.some((c) => c.toLowerCase() === 'bf16')) return true;
  if (capabilities.some((c) => c.toLowerCase() === 'no-bf16')) return false;
  // GTX 10/16 series lack BF16; fail closed for unknown/legacy models.
  return BF16_MODEL_RE.test(gpuType);
}

function normalizeState(state: string | null | undefined): WorkerState {
  const upper = (state ?? 'UNKNOWN').toUpperCase();
  return (WORKER_STATES as readonly string[]).includes(upper) ? (upper as WorkerState) : 'UNKNOWN';
}

function normalizeTrust(raw: RawWorker, state: WorkerState, isSmoke: boolean): TrustProfile {
  const declared = raw.trust_profile?.toUpperCase();
  if (declared && (TRUST_PROFILES as readonly string[]).includes(declared)) {
    return declared as TrustProfile;
  }
  if (state === 'QUARANTINED') return 'QUARANTINED';
  if (isSmoke) return 'TRUSTED_SMOKE';
  const caps = (raw.capabilities ?? raw.capability ?? []).map((c) => c.toLowerCase());
  if (caps.includes('dedicated-secure') || caps.includes('dedicated')) return 'DEDICATED_SECURE';
  return 'REVIEWED_RESEARCH';
}

function normalizeQueue(raw: RawWorker, capabilities: string[], israfel: boolean): string {
  if (raw.queue) return raw.queue;
  const tagged = capabilities.find((c) => c.toLowerCase().startsWith('queue:'));
  if (tagged) return tagged.slice('queue:'.length);
  return israfel ? 'gpu-israfel' : 'gpu-shared';
}

function normalizeSecurityChecks(
  raw: RawWorker,
  capabilities: string[],
  trust: TrustProfile,
): Record<string, boolean> {
  if (raw.security_checks) return { ...raw.security_checks };
  const caps = capabilities.map((c) => c.toLowerCase());
  // Derived defaults from declarative capability tags; explicit rows override.
  return {
    credentials_mounted: caps.includes('credentials-mounted'),
    docker_socket_exposed: caps.includes('docker-socket'),
    privileged_containers: caps.includes('privileged'),
    selinux_enforcing: trust !== 'QUARANTINED' && !caps.includes('selinux-permissive'),
  };
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Normalize a DB or ClearML worker row into the canonical capability record. */
export function normalizeWorker(raw: RawWorker): WorkerRecord {
  const capabilities = [...(raw.capabilities ?? raw.capability ?? [])];
  const israfel = Boolean(raw.israfel);
  const isSmoke = Boolean(raw.is_trusted_smoke) || israfel;
  const state = normalizeState(raw.state);
  const gpuType = raw.gpu_type ?? 'unknown';
  const memory = Number(raw.gpu_memory_gb ?? 0) || 0;
  const trust = normalizeTrust(raw, state, isSmoke);
  const workerId = raw.worker_id ?? raw.id ?? raw.discord_role_id ?? raw.name ?? '';
  return {
    worker_id: String(workerId),
    name: raw.name ?? raw.discord_role_id ?? String(workerId),
    gpu_type: gpuType,
    gpu_memory_gb: memory,
    vram_gb: memory,
    supports_bf16: raw.supports_bf16 ?? supportsBf16(gpuType, capabilities),
    capabilities,
    trust_profile: trust,
    queue: normalizeQueue(raw, capabilities, israfel),
    state,
    israfel,
    is_trusted_smoke: isSmoke,
    security_checks: normalizeSecurityChecks(raw, capabilities, trust),
    clearml_worker_id: raw.clearml_worker_id ?? raw.clearml_id ?? null,
    created_at: toDate(raw.created_at),
    last_seen: toDate(raw.last_seen),
  };
}

/** A worker may accept jobs only when AVAILABLE and not quarantined. */
export function canAcceptJobs(worker: WorkerRecord): boolean {
  return worker.state === 'AVAILABLE' && worker.trust_profile !== 'QUARANTINED';
}
