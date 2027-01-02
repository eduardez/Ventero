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
import { and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { db } from "$lib/server/db";
import {
  enrollSessions,
  jobAttempts,
  nodeCredentials,
  workers,
} from "$lib/db/schema";
import { canTransitionWorker, type WorkerState } from "$lib/schemas/domain";
import {
  CaError,
  caFingerprint,
  certFingerprint,
  certKeyFingerprint,
  csrKeyFingerprint,
  loadCaMaterial,
  normalizeFingerprint,
  signCsr,
  type SignedCert,
} from "./ca";

export const ENROLL_TTL_MS = 10 * 60 * 1000;
export const ENROLL_RATE_LIMIT = { max: 5, windowMs: 60_000 };
// Enrollment polling is once per 2s by the node; keep a burst allowance for
// retries while still limiting abuse by IP.
export const ENROLL_POLL_RATE_LIMIT = { max: 60, windowMs: 60_000 };
export const HEARTBEAT_RATE_LIMIT = { max: 6, windowMs: 60_000 };
export const HEARTBEAT_MAX_BYTES = 8 * 1024;
export const INVENTORY_MAX_BYTES = 16 * 1024;
export const INVENTORY_MAX_ACCELERATORS = 16;
export const NODE_CERT_DAYS = 30;
export const RENEW_OVERLAP_MS = 7 * 24 * 60 * 60 * 1000;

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

function mapCaError(e: unknown): never {
  if (e instanceof CaError) {
    if (e.code === "not_configured") throw error(503, e.message);
    throw error(422, e.message);
  }
  throw e;
}

/**
 * Issue the node certificate for an approved enrollment session, consuming the
 * code transactionally (single use). The CSR's public key must match the
 * key_fingerprint registered at `enroll/start`.
 */
export async function issueEnrollmentCert(code: string, csrPem: string) {
  if (
    typeof csrPem !== "string" ||
    !csrPem.includes("BEGIN CERTIFICATE REQUEST") ||
    csrPem.length > 16_384
  ) {
    throw error(422, "csr_pem must be a PEM certificate request");
  }
  let material;
  try {
    material = loadCaMaterial();
  } catch (e) {
    mapCaError(e);
  }
  const now = new Date();

  const [row] = await db
    .select()
    .from(enrollSessions)
    .where(eq(enrollSessions.code, code))
    .limit(1);
  if (!row) throw error(404, "unknown enrollment code");
  if (row.consumed_at) throw error(409, "enrollment code already consumed");
  if (!row.approved_at || !row.worker_id)
    throw error(409, "enrollment not approved");
  if (row.expires_at.getTime() <= now.getTime())
    throw error(410, "enrollment expired");

  let csrFp: string;
  try {
    csrFp = csrKeyFingerprint(csrPem);
  } catch {
    throw error(422, "CSR public key cannot be parsed");
  }
  if (csrFp !== row.key_fingerprint) {
    throw error(
      422,
      "CSR public key does not match the enrollment key_fingerprint",
    );
  }

  // Sign before consuming the single-use code so a CA failure never burns it.
  let signed: SignedCert;
  try {
    signed = signCsr(csrPem, material, NODE_CERT_DAYS);
  } catch (e) {
    mapCaError(e);
  }

  const session = await db.transaction(async (tx) => {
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
      cert_fingerprint: signed.fingerprint,
      cert_pem: signed.certPem,
      expires_at: signed.expiresAt,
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
    return workerId;
  });

  return {
    cert_pem: signed.certPem,
    ca_pem: signed.caPem,
    cert_fingerprint: signed.fingerprint,
    cert_key_fingerprint: certKeyFingerprint(signed.certPem),
    expires_at: signed.expiresAt.toISOString(),
    worker_id: session,
  };
}

/** Renew a node certificate (mTLS): same public key, old cert overlapping 7 days. */
export async function renewNodeCert(
  workerId: string,
  currentCredId: string,
  csrPem: string,
) {
  if (
    typeof csrPem !== "string" ||
    !csrPem.includes("BEGIN CERTIFICATE REQUEST") ||
    csrPem.length > 16_384
  ) {
    throw error(422, "csr_pem must be a PEM certificate request");
  }
  let material;
  try {
    material = loadCaMaterial();
  } catch (e) {
    mapCaError(e);
  }
  const [current] = await db
    .select()
    .from(nodeCredentials)
    .where(eq(nodeCredentials.id, currentCredId))
    .limit(1);
  if (!current || current.worker_id !== workerId)
    throw error(403, "certificate does not belong to this node");
  let requestedKeyFp: string;
  try {
    requestedKeyFp = csrKeyFingerprint(csrPem);
  } catch {
    throw error(422, "CSR public key cannot be parsed");
  }
  const currentKeyFp = certKeyFingerprint(current.cert_pem);
  if (requestedKeyFp !== currentKeyFp) {
    throw error(422, "renewal CSR must use the current certificate key");
  }
  let signed: SignedCert;
  try {
    signed = signCsr(csrPem, material, NODE_CERT_DAYS);
  } catch (e) {
    mapCaError(e);
  }
  const now = new Date();
  const overlapUntil = new Date(now.getTime() + RENEW_OVERLAP_MS);
  await db.transaction(async (tx) => {
    await tx.insert(nodeCredentials).values({
      worker_id: workerId,
      cert_fingerprint: signed.fingerprint,
      cert_pem: signed.certPem,
      expires_at: signed.expiresAt,
    });
    // Old non-revoked certs expire within the overlap window.
    await tx
      .update(nodeCredentials)
      .set({ expires_at: overlapUntil })
      .where(
        and(
          eq(nodeCredentials.worker_id, workerId),
          isNull(nodeCredentials.revoked_at),
          ne(nodeCredentials.id, current.id),
          sql`${nodeCredentials.expires_at} > ${overlapUntil}`,
        ),
      );
  });
  return {
    cert_pem: signed.certPem,
    ca_pem: signed.caPem,
    cert_fingerprint: signed.fingerprint,
    expires_at: signed.expiresAt.toISOString(),
  };
}

/** Revoke the certificate used for the auth request (self-revoke on compromise). */
export async function revokeCredential(certFingerprintHex: string) {
  const [updated] = await db
    .update(nodeCredentials)
    .set({ revoked_at: new Date() })
    .where(
      and(
        eq(nodeCredentials.cert_fingerprint, certFingerprintHex),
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

/** Describe CA availability for tests/ops without exposing key material. */
export function caStatus(): {
  configured: boolean;
  fingerprint: string | null;
} {
  try {
    const material = loadCaMaterial();
    return { configured: true, fingerprint: caFingerprint(material) };
  } catch {
    return { configured: false, fingerprint: null };
  }
}

export { certFingerprint };
