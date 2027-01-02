/**
 * File: src/lib/server/nodes/service.ts
 * Purpose: Node lifecycle services shared by the node and enrollment routes —
 *          enrollment sessions (single-use code, 10 min), admin approval,
 *          certificate issuance via the internal CA, heartbeat/inventory
 *          updates and reconcile lookup. All DB mutations are scoped to the
 *          certificate's own worker.
 * Backlinks: src/lib/server/nodes/{ca,auth}.ts, src/routes/api/v1/{enroll,node}/**
 * Last: 2025-12-31
 */

import { error } from "@sveltejs/kit";
import { randomBytes } from "node:crypto";
import { and, desc, eq, isNull, ne } from "drizzle-orm";
import { db } from "$lib/server/db";
import {
  enrollSessions,
  jobAttempts,
  nodeCredentials,
  workers,
} from "$lib/db/schema";
import { canTransitionWorker, type WorkerState } from "$lib/schemas/domain";
import {
  keyFingerprintFromPem,
  normalizeFingerprint,
  spkiDerFromPem,
} from "./signature";
import { KEY_OVERLAP_MS } from "./auth";
import { bindEnrollmentNode } from "$lib/server/workers/reconcile";
import { upsertGpuDevice } from "$lib/server/workers/reconcile";

export const ENROLL_TTL_MS = 10 * 60 * 1000;
export const ENROLL_RATE_LIMIT = { max: 5, windowMs: 60_000 };
// Enrollment polling is once per 2s by the node; keep a burst allowance for
// retries while still limiting abuse by IP.
export const ENROLL_POLL_RATE_LIMIT = { max: 60, windowMs: 60_000 };
export const HEARTBEAT_RATE_LIMIT = { max: 6, windowMs: 60_000 };
export const HEARTBEAT_MAX_BYTES = 8 * 1024;
export const INVENTORY_MAX_BYTES = 16 * 1024;
export const INVENTORY_MAX_ACCELERATORS = 16;
export const ROTATE_OVERLAP_MS = KEY_OVERLAP_MS;

const HOSTNAME_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;

/** Parsed enrollment body; invalid input throws a SvelteKit 422 error. */
export interface EnrollStartInput {
  key_fingerprint: string;
  hostname: string;
  gpu_count: number;
}

export function parseEnrollStart(body: unknown): EnrollStartInput {
  const b = (body ?? {}) as Record<string, unknown>;
  const fp =
    typeof b.key_fingerprint === "string"
      ? normalizeFingerprint(b.key_fingerprint)
      : null;
  if (!fp) throw error(422, "key_fingerprint must be sha256 hex or base64");
  const hostname = typeof b.hostname === "string" ? b.hostname.trim() : "";
  if (!HOSTNAME_RE.test(hostname))
    throw error(422, "hostname must match hostname syntax");
  const gpuCount = typeof b.gpu_count === "number" ? b.gpu_count : 0;
  if (!Number.isInteger(gpuCount) || gpuCount < 0 || gpuCount > 8) {
    throw error(422, "gpu_count must be an integer between 0 and 8");
  }
  return { key_fingerprint: fp, hostname, gpu_count: gpuCount };
}

/** Fixed-window in-memory rate limiter keyed by string. */
interface Bucket {
  count: number;
  resetAt: number;
}
const buckets = new Map<string, Bucket>();

export function checkRateLimit(
  key: string,
  limit: { max: number; windowMs: number },
  now = Date.now(),
): boolean {
  const existing = buckets.get(key);
  if (!existing || existing.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + limit.windowMs });
    if (buckets.size > 10_000) buckets.clear();
    return true;
  }
  if (existing.count >= limit.max) return false;
  existing.count += 1;
  return true;
}

/** Test helper. */
export function resetRateLimits(): void {
  buckets.clear();
}

function newEnrollCode(): string {
  // 8 chars from an unambiguous 32-char alphabet (160 bits of entropy? no: 5 bits * 8 = 40 bits).
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(8);
  let out = "";
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

export function verifyUrlFor(baseUrl: string, code: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/enroll?code=${encodeURIComponent(code)}`;
}

/** Create a pending enrollment session. */
export async function startEnrollment(
  input: EnrollStartInput,
  baseUrl: string,
) {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ENROLL_TTL_MS);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = newEnrollCode();
    const inserted = await db
      .insert(enrollSessions)
      .values({
        code,
        key_fingerprint: input.key_fingerprint,
        hostname: input.hostname,
        gpu_count: input.gpu_count,
        expires_at: expiresAt,
      })
      .onConflictDoNothing()
      .returning({ code: enrollSessions.code });
    if (inserted.length) {
      return {
        enroll_code: code,
        verify_url: verifyUrlFor(baseUrl, code),
        expires_at: expiresAt.toISOString(),
      };
    }
  }
  throw error(503, "could not allocate an enrollment code");
}

export type PollStatus = "pending" | "approved" | "consumed" | "expired";

export async function pollEnrollment(code: string) {
  const [row] = await db
    .select()
    .from(enrollSessions)
    .where(eq(enrollSessions.code, code))
    .limit(1);
  if (!row) throw error(404, "unknown enrollment code");
  const now = Date.now();
  let status: PollStatus;
  if (row.consumed_at) status = "consumed";
  else if (row.expires_at.getTime() <= now) status = "expired";
  else if (row.approved_at && row.worker_id) status = "approved";
  else status = "pending";
  return {
    status,
    node_id: status === "approved" ? row.worker_id : null,
    hostname: row.hostname,
    gpu_count: row.gpu_count,
    expires_at: row.expires_at.toISOString(),
  };
}

export interface ApproveInput {
  trust_profile?: string;
  gpu_type?: string;
  gpu_memory_gb?: number;
  supports_bf16?: boolean;
  owner_discord_user_id?: string | null;
  policy?: Record<string, unknown>;
}

const TRUST_PROFILES = [
  "TRUSTED_SMOKE",
  "REVIEWED_RESEARCH",
  "DEDICATED_SECURE",
];

export function parseApproveInput(body: unknown): ApproveInput {
  const b = (body ?? {}) as Record<string, unknown>;
  const out: ApproveInput = {};
  if (typeof b.trust_profile === "string") {
    if (!TRUST_PROFILES.includes(b.trust_profile))
      throw error(422, "invalid trust_profile");
    out.trust_profile = b.trust_profile;
  }
  if (typeof b.gpu_type === "string" && b.gpu_type.length <= 64)
    out.gpu_type = b.gpu_type;
  if (typeof b.gpu_memory_gb === "number") {
    if (
      !Number.isInteger(b.gpu_memory_gb) ||
      b.gpu_memory_gb < 1 ||
      b.gpu_memory_gb > 1024
    ) {
      throw error(422, "gpu_memory_gb must be an integer between 1 and 1024");
    }
    out.gpu_memory_gb = b.gpu_memory_gb;
  }
  if (typeof b.supports_bf16 === "boolean") out.supports_bf16 = b.supports_bf16;
  if (
    typeof b.owner_discord_user_id === "string" ||
    b.owner_discord_user_id === null
  ) {
    out.owner_discord_user_id = b.owner_discord_user_id as string | null;
  }
  if (b.policy && typeof b.policy === "object" && !Array.isArray(b.policy)) {
    out.policy = b.policy as Record<string, unknown>;
  }
  return out;
}

/**
 * Approve a pending enrollment: creates the worker as PENDING_APPROVAL and
 * binds the session to it. Only an unexpired, unapproved, uncontested session
 * can be approved (single winner under concurrency).
 */
export async function approveEnrollment(
  code: string,
  approver: string,
  input: ApproveInput,
) {
  const now = new Date();
  return db.transaction(async (tx) => {
    const [session] = await tx
      .select()
      .from(enrollSessions)
      .where(eq(enrollSessions.code, code))
      .limit(1)
      .for("update");
    if (!session) throw error(404, "unknown enrollment code");
    if (session.consumed_at) throw error(409, "enrollment already consumed");
    if (session.approved_at) throw error(409, "enrollment already approved");
    if (session.expires_at.getTime() <= now.getTime())
      throw error(410, "enrollment expired");

    // Worker name: hostname, disambiguated when it already exists.
    let name = session.hostname;
    const [existing] = await tx
      .select({ id: workers.id })
      .from(workers)
      .where(eq(workers.name, name))
      .limit(1);
    if (existing) name = `${session.hostname}-${code.toLowerCase()}`;

    const [worker] = await tx
      .insert(workers)
      .values({
        name,
        discord_role_id: `node:${code}`,
        capability: ["node:execute"],
        trust_profile: input.trust_profile ?? "TRUSTED_SMOKE",
        queue: "community",
        israfel: false,
        gpu_type: input.gpu_type ?? "nvidia",
        gpu_memory_gb: input.gpu_memory_gb ?? 4,
        supports_bf16: input.supports_bf16 ?? false,
        is_trusted_smoke:
          (input.trust_profile ?? "TRUSTED_SMOKE") === "TRUSTED_SMOKE",
        state: "PENDING_APPROVAL",
        owner_discord_user_id: input.owner_discord_user_id ?? null,
        policy: input.policy ?? {},
      })
      .returning();

    await tx
      .update(enrollSessions)
      .set({ approved_at: now, approved_by: approver, worker_id: worker.id })
      .where(eq(enrollSessions.code, code));

    // Bind the approved worker to its physical node (re-enrollment of the
    // same hostname reuses the node instead of duplicating it).
    await bindEnrollmentNode(tx, { workerId: worker.id, hostname: session.hostname }, now);

    return {
      worker_id: worker.id,
      name: worker.name,
      state: worker.state,
      approved_at: now.toISOString(),
    };
  });
}

/** Reject a pending enrollment (admin action): expires it immediately. */
export async function rejectEnrollment(code: string) {
  const [updated] = await db
    .update(enrollSessions)
    .set({ expires_at: new Date(0) })
    .where(
      and(eq(enrollSessions.code, code), isNull(enrollSessions.approved_at)),
    )
    .returning({ code: enrollSessions.code });
  if (!updated) throw error(404, "unknown or already approved enrollment code");
  return { code: updated.code, status: "rejected" };
}

/** List pending enrollment sessions for the admin UI. */
export async function listPendingEnrollments() {
  const now = new Date();
  const rows = await db
    .select()
    .from(enrollSessions)
    .orderBy(desc(enrollSessions.created_at))
    .limit(50);
  return rows
    .filter(
      (r) =>
        !r.consumed_at &&
        !r.approved_at &&
        r.expires_at.getTime() > now.getTime(),
    )
    .map((r) => ({
      code: r.code,
      hostname: r.hostname,
      gpu_count: r.gpu_count,
      key_fingerprint: r.key_fingerprint.slice(0, 16),
      created_at: r.created_at.toISOString(),
      expires_at: r.expires_at.toISOString(),
    }));
}

/** Validate a P-256 SPKI PEM and return { pem, fingerprint }, or throw 422. */
export function parsePublicKeyPem(value: unknown): { pem: string; fingerprint: string } {
  if (typeof value !== "string" || value.length > 4096) {
    throw error(422, "public_key_pem must be a P-256 SPKI PEM");
  }
  const pem = value.trim();
  const der = spkiDerFromPem(pem);
  if (!der) throw error(422, "public_key_pem must be a P-256 SPKI PEM");
  return { pem, fingerprint: keyFingerprintFromPem(pem)! };
}

/**
 * Activate an approved enrollment: proof-of-possession signature (verified by
 * the route against public_key_pem, keyid == session.key_fingerprint) is
 * complete; consume the single-use code transactionally, persist the key-based
 * credential, and make the worker AVAILABLE.
 */
export async function activateEnrollment(
  code: string,
  publicKeyPem: string,
  providedFingerprint: string,
) {
  const now = new Date();
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(enrollSessions)
      .where(eq(enrollSessions.code, code))
      .limit(1)
      .for("update");
    if (!row) throw error(404, "unknown enrollment code");
    if (row.consumed_at) throw error(409, "enrollment code already consumed");
    if (!row.approved_at || !row.worker_id)
      throw error(409, "enrollment not approved");
    if (row.expires_at.getTime() <= now.getTime())
      throw error(410, "enrollment expired");
    if (row.key_fingerprint !== providedFingerprint) {
      throw error(
        422,
        "public key fingerprint does not match the enrollment key_fingerprint",
      );
    }

    const consumed = await tx
      .update(enrollSessions)
      .set({ consumed_at: now })
      .where(
        and(eq(enrollSessions.code, code), isNull(enrollSessions.consumed_at)),
      )
      .returning({ worker_id: enrollSessions.worker_id });
    if (consumed.length === 0 || !consumed[0].worker_id) {
      throw error(409, "enrollment code already consumed");
    }
    const workerId = consumed[0].worker_id;
    await tx.insert(nodeCredentials).values({
      worker_id: workerId,
      key_fingerprint: providedFingerprint,
      public_key_pem: publicKeyPem,
    });
    const [worker] = await tx
      .select({ state: workers.state })
      .from(workers)
      .where(eq(workers.id, workerId))
      .limit(1);
    if (
      worker &&
      canTransitionWorker(worker.state as WorkerState, "AVAILABLE")
    ) {
      await tx
        .update(workers)
        .set({ state: "AVAILABLE", enrolled_at: now, updated_at: now })
        .where(eq(workers.id, workerId));
    } else if (worker) {
      await tx
        .update(workers)
        .set({ enrolled_at: now, updated_at: now })
        .where(eq(workers.id, workerId));
    }
    return {
      worker_id: workerId,
      key_fingerprint: providedFingerprint,
      activated_at: now.toISOString(),
    };
  });
}

/**
 * Rotate a node key: signed with the old key (verified by the route). Insert
 * the new credential bound to the same worker; mark old non-revoked keys
 * superseded with a 7-day overlap (auth rejects them after the window).
 */
export async function rotateNodeKey(
  workerId: string,
  currentCredId: string,
  newPublicKeyPem: string,
  newFingerprint: string,
) {
  const now = new Date();
  const overlapUntil = new Date(now.getTime() + ROTATE_OVERLAP_MS);
  const [current] = await db
    .select()
    .from(nodeCredentials)
    .where(eq(nodeCredentials.id, currentCredId))
    .limit(1);
  if (!current || current.worker_id !== workerId) {
    throw error(403, "key does not belong to this node");
  }
  if (newFingerprint === current.key_fingerprint) {
    throw error(422, "new key must differ from the current key");
  }
  const [existing] = await db
    .select({ id: nodeCredentials.id })
    .from(nodeCredentials)
    .where(eq(nodeCredentials.key_fingerprint, newFingerprint))
    .limit(1);
  if (existing) throw error(409, "new key is already registered");

  await db.transaction(async (tx) => {
    await tx.insert(nodeCredentials).values({
      worker_id: workerId,
      key_fingerprint: newFingerprint,
      public_key_pem: newPublicKeyPem,
    });
    // Old key keeps a 7-day overlap from now; auth rejects it once
    // superseded_at + KEY_OVERLAP_MS <= now.
    await tx
      .update(nodeCredentials)
      .set({ superseded_at: now })
      .where(eq(nodeCredentials.id, currentCredId));
  });
  return {
    key_fingerprint: newFingerprint,
    supersedes: current.key_fingerprint,
    overlap_until: overlapUntil.toISOString(),
    worker_id: workerId,
  };
}

/** Revoke a key credential (self-revoke or admin). */
export async function revokeCredential(keyFingerprintHex: string) {
  const [updated] = await db
    .update(nodeCredentials)
    .set({ revoked_at: new Date() })
    .where(
      and(
        eq(nodeCredentials.key_fingerprint, keyFingerprintHex),
        isNull(nodeCredentials.revoked_at),
      ),
    )
    .returning({ id: nodeCredentials.id });
  return Boolean(updated);
}

/** Validated heartbeat payload. */
export interface HeartbeatInput {
  local_state: string;
  capacity?: Record<string, unknown>;
}

const LOCAL_STATES = [
  "AVAILABLE",
  "BUSY",
  "PAUSED",
  "DRAINING",
  "OFFLINE",
  "UNCERTAIN",
  "UNKNOWN",
];

export function parseHeartbeat(body: unknown): HeartbeatInput {
  const b = (body ?? {}) as Record<string, unknown>;
  const localState =
    typeof b.local_state === "string" ? b.local_state : "UNKNOWN";
  if (!LOCAL_STATES.includes(localState))
    throw error(422, "invalid local_state");
  const capacity =
    b.capacity && typeof b.capacity === "object" && !Array.isArray(b.capacity)
      ? (b.capacity as Record<string, unknown>)
      : undefined;
  return { local_state: localState, capacity };
}

/**
 * Apply a heartbeat to the node's own worker row. Mirrors local state into the
 * worker state only through allowed transitions; never touches other workers.
 */
export async function applyHeartbeat(workerId: string, input: HeartbeatInput) {
  const now = new Date();
  const [worker] = await db
    .select()
    .from(workers)
    .where(eq(workers.id, workerId))
    .limit(1);
  if (!worker) throw error(404, "worker not found");
  const current = worker.state as WorkerState;
  const target = input.local_state as WorkerState;
  let nextState = current;
  if (
    target !== current &&
    target !== "UNKNOWN" &&
    canTransitionWorker(current, target)
  ) {
    nextState = target;
  }
  const policy = {
    ...((worker.policy ?? {}) as Record<string, unknown>),
    ...(input.capacity ? { capacity: input.capacity } : {}),
  };
  await db
    .update(workers)
    .set({
      last_heartbeat_at: now,
      local_state: input.local_state,
      state: nextState,
      policy,
      updated_at: now,
    })
    .where(eq(workers.id, workerId));
  return { server_time: now.toISOString(), state: nextState };
}

export interface InventoryInput {
  revision: number;
  accelerators: Array<{
    uuid: string;
    model?: string;
    vram_mb?: number;
    driver_version?: string;
  }>;
}

export function parseInventory(body: unknown): InventoryInput {
  const b = (body ?? {}) as Record<string, unknown>;
  if (
    typeof b.revision !== "number" ||
    !Number.isInteger(b.revision) ||
    b.revision < 1
  ) {
    throw error(422, "revision must be a positive integer");
  }
  if (
    !Array.isArray(b.accelerators) ||
    b.accelerators.length > INVENTORY_MAX_ACCELERATORS
  ) {
    throw error(
      422,
      `accelerators must be an array of at most ${INVENTORY_MAX_ACCELERATORS}`,
    );
  }
  const accelerators = b.accelerators.map((raw, i) => {
    const a = (raw ?? {}) as Record<string, unknown>;
    const uuid = typeof a.uuid === "string" ? a.uuid.trim() : "";
    if (!uuid || uuid.length > 128 || !/^[A-Za-z0-9:_-]+$/.test(uuid)) {
      throw error(422, `accelerators[${i}].uuid invalid`);
    }
    return {
      uuid,
      model: typeof a.model === "string" ? a.model.slice(0, 128) : undefined,
      vram_mb:
        typeof a.vram_mb === "number" && Number.isFinite(a.vram_mb)
          ? Math.trunc(a.vram_mb)
          : undefined,
      driver_version:
        typeof a.driver_version === "string"
          ? a.driver_version.slice(0, 64)
          : undefined,
    };
  });
  return { revision: b.revision, accelerators };
}

/** Inventory PUT: revision must be strictly increasing on the node's own row. */
export async function applyInventory(workerId: string, input: InventoryInput) {
  const now = new Date();
  const [worker] = await db
    .select()
    .from(workers)
    .where(eq(workers.id, workerId))
    .limit(1);
  if (!worker) throw error(404, "worker not found");
  const policy = (worker.policy ?? {}) as Record<string, unknown>;
  const previous =
    typeof policy.inventory_revision === "number"
      ? policy.inventory_revision
      : 0;
  if (input.revision <= previous) {
    throw error(
      409,
      `stale inventory revision ${input.revision} <= ${previous}`,
    );
  }
  const nextPolicy = {
    ...policy,
    inventory_revision: input.revision,
    accelerators: input.accelerators.map((a) => ({
      uuid: a.uuid,
      model: a.model ?? "unknown",
      vram_mb: a.vram_mb ?? null,
      driver_version: a.driver_version ?? null,
    })),
  };
  await db
    .update(workers)
    .set({ policy: nextPolicy, updated_at: now })
    .where(eq(workers.id, workerId));

  // Normalize the reported devices into gpu_devices (once per hardware UUID)
  // when the worker is bound to a physical node. Unlinked workers keep
  // reporting in policy.accelerators only; they never count as capacity.
  if (worker.node_id) {
    for (const a of input.accelerators) {
      if (!a.uuid?.trim()) continue;
      await upsertGpuDevice(
        worker.node_id,
        {
          uuid: a.uuid,
          model: a.model ?? undefined,
          memory_mb: a.vram_mb ?? 0,
        },
        now,
      );
    }
  }

  return {
    revision: input.revision,
    worker_id: workerId,
    observed_at: now.toISOString(),
  };
}

/**
 * Reconcile: read-only startup view for a node. Ventero no longer offers work
 * or tracks container leases; ClearML Agent owns local containers. Historic
 * attempt rows are reported for context only, never to reclaim work.
 */
export async function reconcileNode(workerId: string) {
  const [attempt] = await db
    .select()
    .from(jobAttempts)
    .where(
      and(
        eq(jobAttempts.worker_id, workerId),
        ne(jobAttempts.state, "FINISHED"),
      ),
    )
    .orderBy(desc(jobAttempts.created_at))
    .limit(1);
  if (!attempt) {
    return {
      active_attempt: null,
      recovery_hint: "idle",
      scheduler: "clearml",
      action_required: "none",
    };
  }
  return {
    active_attempt: {
      id: attempt.attempt_id,
      job_id: attempt.job_id,
      generation: attempt.generation,
      state: attempt.state,
      backend: attempt.backend,
      historical: true,
    },
    recovery_hint: "observe_only",
    scheduler: "clearml",
    action_required: "reconcile_local_clearml_agent",
  };
}

