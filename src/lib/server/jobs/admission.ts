/**
 * File: src/lib/server/jobs/admission.ts
 * Purpose: PR05 admin/API job admission — validates a job against the approved
 *          template/version catalogue, derives smoke/test labels, and persists
 *          job + review + audit + job_event in one transaction. Idempotent by
 *          `Idempotency-Key`: same actor + key + payload returns the same job,
 *          a different payload with the same key is 409.
 * Backlinks: src/routes/api/v1/jobs/+server.ts, src/lib/db/schema.ts
 * Last: 2025-12-31
 */

import { error } from '@sveltejs/kit';
import { and, eq } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { db, type DbTransaction } from '$lib/server/db';
import { auditEvents, jobEvents, jobs, reviews, templateVersions } from '$lib/db/schema';
import { parseManifest, resolveRuntimeImage } from '$lib/server/jobs/manifest';
import { nextDisplayId } from '$lib/server/jobs/service';
import type { Role } from '$lib/schemas/domain';

export function labelForManifest(kind: string, dataset: string | null | undefined): 'smoke-test' | 'test' | 'training' {
  if (kind === 'smoke') return 'smoke-test';
  if (dataset === 'synthetic-grid') return 'test';
  return 'training';
}

export function adminOnlyLaunchBlock(role: Role): string | null {
  return role === 'admin' ? null : 'Missing capability: jobs:launch:admin';
}

export const ADMIN_ORIGIN = 'ADMIN_WEB';

export interface AdmissionInput {
  repo: string;
  project: string;
  ref?: string;
  commit_sha?: string;
  template?: { name: string; version: string };
  manifest: Record<string, unknown>;
  priority?: number;
  trust_profile?: string;
  max_runtime_minutes?: number;
  vram_gb_required?: number;
  needs_bf16?: boolean;
  params?: Record<string, unknown>;
  dataset_key?: string;
}

export interface AdmissionContext {
  actor: string;
  role: Role;
  guildId: string;
  idempotencyKey: string | null;
  origin?: string;
  project?: string;
  environment?: string;
  official?: boolean;
  /** Trusted PR policy output, never copied from the submitted manifest. */
  reviewedImage?: { image: string; digest: string };
}

export interface AdmissionResult {
  row: typeof jobs.$inferSelect;
  replayed: boolean;
}

/** Canonical JSON for idempotency body comparison (stable key order). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function admissionPayloadHash(input: AdmissionInput & Pick<AdmissionContext, 'reviewedImage'>): string {
  return createHash('sha256').update(canonicalJson(input)).digest('hex');
}

/** Enforce admin-only launch capability (researchers get 403). */
export function assertCanLaunchAdmin(actorRole: Role): void {
  if (actorRole !== 'admin') throw error(403, 'Missing capability: jobs:launch:admin');
}

/**
 * Validate an admission request before any DB write. Returns the parsed manifest
 * and the pinned image resolved from the approved template when supplied.
 */
export async function resolveAdmission(input: AdmissionInput) {
  const merged = structuredClone(input.manifest);
  if (input.params) {
    merged.params = { ...((merged.params as Record<string, unknown>) ?? {}), ...input.params };
  }
  if (input.template) {
    const [template] = await db
      .select()
      .from(templateVersions)
      .where(
        and(
          eq(templateVersions.name, input.template.name),
          eq(templateVersions.version, input.template.version)
        )
      )
      .limit(1);
    if (!template) throw error(422, `unknown template ${input.template.name}@${input.template.version}`);
    if (!template.approved_at) throw error(422, 'template is not approved');
    const pinned = resolveRuntimeImage(template.image, template.image_digest);
    if (!merged.image) {
      merged.image = pinned.alias;
    } else {
      const requested = resolveRuntimeImage(String(merged.image));
      if (requested.digest !== pinned.digest) {
        throw error(422, `runtime image does not match pinned template runtime: ${pinned.image}@${pinned.digest}`);
      }
      merged.image = requested.alias;
    }
  }
  let parsed;
  try {
    parsed = parseManifest(merged);
  } catch (e) {
    throw error(422, `manifest invalid: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (parsed.issues.length) throw error(422, `manifest invalid: ${parsed.issues.join('; ')}`);
  const m = parsed.manifest;
  const trustProfile =
    input.trust_profile && ['TRUSTED_SMOKE', 'REVIEWED_RESEARCH', 'DEDICATED_SECURE'].includes(input.trust_profile)
      ? input.trust_profile
      : m.kind === 'smoke'
        ? 'TRUSTED_SMOKE'
        : 'REVIEWED_RESEARCH';
  const vram =
    input.vram_gb_required ??
    (typeof m.params.vram_gb_required === 'number' ? Math.trunc(m.params.vram_gb_required) : 4);
  const needsBf16 = input.needs_bf16 ?? m.params.needs_bf16 === true;
  return { parsed, m, trustProfile, vram, needsBf16 };
}

/**
 * Admit a job atomically: job row + pending review + job_events + audit_events.
 * `idempotency_key` is unique per job; repeated key with same payload replays
 * the original job (200), with a different payload returns 409.
 */
export async function admitJob(input: AdmissionInput, ctx: AdmissionContext): Promise<AdmissionResult> {
  const project = input.project?.trim() || ctx.project?.trim() || '';
  if (!project) throw error(422, 'project is required');
  const reviewed = ctx.reviewedImage;
  if (reviewed && (ctx.origin !== 'DISCORD_RUN' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(reviewed.image)
    || !/^sha256:[0-9a-f]{64}$/.test(reviewed.digest))) {
    throw error(422, 'Invalid reviewed PR image or digest');
  }
  const bodyHash = reviewed ? admissionPayloadHash({ ...input, reviewedImage: reviewed }) : admissionPayloadHash(input);
  if (ctx.idempotencyKey) {
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(ctx.idempotencyKey)) {
      throw error(422, 'Idempotency-Key must be 8-128 chars of [A-Za-z0-9._:-]');
    }
    const [existing] = await db
      .select()
      .from(jobs)
      .where(eq(jobs.idempotency_key, ctx.idempotencyKey))
      .limit(1);
    if (existing) {
      const stored = JSON.parse(existing.manifest_json || '{}');
      const storedHash = stored?.admission_hash ?? null;
      if (existing.owner_discord_user_id !== ctx.actor || storedHash !== bodyHash) {
        throw error(409, 'Idempotency-Key reused with a different payload or actor');
      }
      return { row: existing, replayed: true };
    }
  }

  const { parsed, m, trustProfile, vram, needsBf16 } = await resolveAdmission(input);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + m.max_runtime_minutes * 60_000);
  const manifestWithHash = { ...m, admission_hash: bodyHash };
  const marker = labelForManifest(m.kind, m.dataset);

  return db.transaction(async (tx: DbTransaction) => {
    const displayId = await nextDisplayId();
    const result = await tx
      .insert(jobs)
      .values({
        display_id: displayId,
        repo: input.repo,
        project,
        commit_sha: input.commit_sha?.trim() || input.ref?.trim() || 'main',
        manifest_json: JSON.stringify(manifestWithHash),
        manifest_hash: parsed.hash,
        kind: m.kind,
        trust_profile: trustProfile,
        image: reviewed?.image ?? parsed.image,
        image_digest: reviewed?.digest ?? parsed.digest,
        owner_discord_user_id: ctx.actor,
        guild_id: ctx.guildId,
        state: 'PENDING_REVIEW',
        state_machine: 'v1',
        priority: input.priority ?? 0,
        idempotency_key: ctx.idempotencyKey,
        origin: ctx.origin ?? ADMIN_ORIGIN,
        environment: ctx.environment ?? 'development',
        official: ctx.official ?? false,
        resources: m.resources,
        vram_gb_required: vram,
        needs_bf16: needsBf16,
        created_at: now,
        updated_at: now,
        expires_at: expiresAt,
        expires_at_exceeded: false,
      })
      .onConflictDoNothing()
      .returning();
    const [row] = result;

    if (!row) {
      // Concurrent retry of the same Idempotency-Key.
      const [raced] = await tx
        .select()
        .from(jobs)
        .where(eq(jobs.idempotency_key, ctx.idempotencyKey as string))
        .limit(1);
      if (raced && raced.owner_discord_user_id === ctx.actor && JSON.parse(raced.manifest_json).admission_hash === bodyHash) {
        return { row: raced, replayed: true };
      }
      throw error(409, 'job admission conflicted; retry');
    }

    await tx.insert(reviews).values({
      job_id: row.id,
      job_attempt_id: 'n/a',
      decision: 'pending',
      decision_detail: { requested_by: ctx.actor, marker, template: input.template ?? null },
      decided_by: ctx.actor,
      resolved: false,
    });
    await tx.insert(jobEvents).values({
      job_id: row.id,
      event_type: 'job.admitted',
      detail: {
        from_state: null,
        to_state: 'PENDING_REVIEW',
        manifest_hash: parsed.hash,
        origin: ctx.origin ?? ADMIN_ORIGIN,
        marker,
      },
    });
    await tx.insert(auditEvents).values({
      job_id: row.id,
      user_id: ctx.actor,
      event_type: 'job.admitted',
      detail: {
        role: ctx.role,
        origin: ctx.origin ?? ADMIN_ORIGIN,
        environment: ctx.environment ?? 'development',
        official: ctx.official ?? false,
        project,
        marker,
        idempotency_key: ctx.idempotencyKey,
      },
    });
    return { row, replayed: false };
  });
}
