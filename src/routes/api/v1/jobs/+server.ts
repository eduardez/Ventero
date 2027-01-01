/**
 * File: src/routes/api/v1/jobs/+server.ts
 * Purpose: Jobs collection API — GET list (RBAC-filtered, state/owner/limit),
 *          POST admin launch (`jobs:launch:admin` + MFA + Origin + Idempotency-Key)
 *          or contributor submit with strict manifest validation (and dry-run),
 *          PATCH state transition guarded by the domain state machine.
 * Backlinks: src/lib/server/jobs/service.ts, src/lib/server/jobs/manifest.ts,
 *            src/lib/schemas/domain.ts, src/lib/db/schema.ts
 * Last: 2025-12-30
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { and, desc, eq, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '$lib/server/db';
import { jobs } from '$lib/db/schema';
import { canTransition, jobStateSchema } from '$lib/schemas/domain';
import { assertNotSuspended, hasCapability } from '$lib/server/auth';
import {
  manifestSchema,
  parseManifest,
  resolveRuntimeImage,
  type RuntimeResolution,
} from '$lib/server/jobs/manifest';
import {
  jobView,
  nextDisplayId,
  recordJobEvent,
  requireCap,
  requireJobListRead,
  transitionJob,
  getJobOr404,
} from '$lib/server/jobs/service';
import { admitJob, ADMIN_ORIGIN } from '$lib/server/jobs/admission';
import { requireAdminMfa, requireSameOrigin } from '$lib/server/auth/mfa';
import { resolveSession } from '$lib/server/auth';

const createSchema = z.object({
  repo: z.string().min(3).max(200),
  ref: z.string().min(1).max(200).default('main'),
  commit_sha: z
    .string()
    .max(200)
    .transform((value) => value.trim())
    .refine((value) => value.length > 0, 'commit_sha must not be empty')
    .optional(),
  manifest: manifestSchema.nullable().optional(),
  manifest_overrides: z
    .object({
      params: z
        .record(z.string(), z.union([z.string().max(256), z.number(), z.boolean()]))
        .optional(),
    })
    .strict()
    .optional(),
  // Flat wizard fields (mapped into the manifest when `manifest` is absent).
  image: z.string().max(200).optional(),
  image_digest: z.string().max(200).optional(),
  resources: z.record(z.string(), z.unknown()).optional(),
  vram_gb_required: z.coerce.number().int().min(1).max(1024).optional(),
  needs_bf16: z.boolean().optional(),
  trust_profile: z.string().max(64).optional(),
  params: z.record(z.string(), z.union([z.string().max(256), z.number(), z.boolean()])).optional(),
  max_runtime_minutes: z.coerce.number().int().min(1).max(240).optional(),
  dataset_key: z.string().max(128).optional(),
  template: z
    .object({ name: z.string().max(64), version: z.string().max(32) })
    .optional(),
  priority: z.number().int().min(0).max(10).default(0),
  dry_run: z.boolean().default(false),
});

const patchSchema = z.object({
  job_id: z.string().min(1).max(64),
  state: jobStateSchema,
  priority: z.number().int().min(0).max(10).optional(),
});

const listQuerySchema = z.object({
  state: jobStateSchema.optional(),
  owner: z.string().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

/** GET /api/v1/jobs — list jobs; researchers only see their own. */
export const GET: RequestHandler = async (event) => {
  const parsed = listQuerySchema.safeParse({
    state: event.url.searchParams.get('state') ?? undefined,
    owner: event.url.searchParams.get('owner') ?? undefined,
    limit: event.url.searchParams.get('limit') ?? undefined,
  });
  if (!parsed.success) {
    throw error(422, `invalid query: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
  }
  const { state, owner, limit } = parsed.data;

  const session = requireJobListRead(event);
  const canAny = hasCapability(session.role, 'jobs:read:any');

  const filters: SQL[] = [];
  if (state) filters.push(eq(jobs.state, state));
  if (canAny) {
    if (owner) filters.push(eq(jobs.owner_discord_user_id, owner));
  } else {
    filters.push(eq(jobs.owner_discord_user_id, session.userId));
  }

  const rows = await db
    .select()
    .from(jobs)
    .where(filters.length ? and(...filters) : undefined)
    .orderBy(desc(jobs.created_at))
    .limit(limit);

  return json({ jobs: rows.map(jobView) });
};

/** POST /api/v1/jobs — create job (or dry-run validate) from a v1 manifest. */
export const POST: RequestHandler = async (event) => {
  const session = requireCap(event, 'jobs:create');
  await assertNotSuspended(session.userId);

  let body: unknown;
  try {
    body = await event.request.json();
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const parsed = createSchema.safeParse(body);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw error(422, `invalid body: ${issues}`);
  }
  const input = parsed.data;

  // Wizard payloads resolve against the catalog by exact alias/reference/digest.
  let resolvedImage: RuntimeResolution | null = null;
  if (!input.manifest) {
    try {
      resolvedImage = resolveRuntimeImage(input.image, input.image_digest);
    } catch (e) {
      throw error(422, `invalid runtime image: ${e instanceof Error ? e.message : String(e)}`);
    }
  } else if (input.image_digest) {
    try {
      const manifestImage = String((input.manifest as Record<string, unknown>).image ?? '');
      const resolved = resolveRuntimeImage(manifestImage, input.image_digest);
      if (resolved.alias !== manifestImage) throw new Error('image digest mismatch');
    } catch (e) {
      throw error(422, `invalid runtime image: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const imageAlias = resolvedImage?.alias ?? 'pytorch-2-7-cuda12';
  const wizardParams: Record<string, unknown> = {
    ...(input.params ?? {}),
    ...(input.vram_gb_required !== undefined ? { vram_gb_required: input.vram_gb_required } : {}),
    ...(input.needs_bf16 !== undefined ? { needs_bf16: input.needs_bf16 } : {}),
  };
  const wizardResources = (input.resources ?? {}) as Record<string, unknown>;
  const gpuResource = (wizardResources.gpu ?? {}) as Record<string, unknown>;

  // Effective manifest: explicit manifest or wizard/default manifest, then param overrides.
  const base = (input.manifest ?? {
    version: 1,
    kind: 'smoke',
    image: imageAlias,
    entrypoint: 'train.py',
    dataset: input.dataset_key ? input.dataset_key : null,
    params: wizardParams,
    resources: {
      cpu: Number(wizardResources.cpu) || 1,
      ram_gb: Number(wizardResources.ram_gb) || 4,
      gpu: Number(gpuResource.count ?? wizardResources.gpu) || 1,
    },
    max_runtime_minutes: input.max_runtime_minutes ?? 10,
  }) as Record<string, unknown>;
  const merged = structuredClone(base);
  if (input.manifest_overrides?.params) {
    merged.params = {
      ...((merged.params as Record<string, unknown>) ?? {}),
      ...input.manifest_overrides.params,
    };
  }

  let parsedManifest;
  try {
    parsedManifest = parseManifest(merged);
  } catch (e) {
    throw error(422, `manifest invalid: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Admin direct launch (PR05): `jobs:launch:admin` + MFA + Origin + Idempotency-Key.
  // Non-admin callers keep the contributor submit path (403 if they hold jobs:create only).
  if (!input.dry_run) {
    const session = resolveSession(event);
    if (!session) throw error(401, 'Authentication required');
    if (hasCapability(session.role, 'jobs:launch:admin')) {
      requireSameOrigin(event);
      requireAdminMfa(event);
      const idem = event.request.headers.get('idempotency-key');
      if (!idem) throw error(422, 'Idempotency-Key header required for admin launch');
      const admitted = await admitJob(
        {
          repo: input.repo,
          ref: input.ref,
          commit_sha: input.commit_sha,
          template: input.template,
          manifest: merged,
          priority: input.priority,
          trust_profile: input.trust_profile,
          max_runtime_minutes: input.max_runtime_minutes,
          vram_gb_required: input.vram_gb_required,
          needs_bf16: input.needs_bf16,
          params: input.params,
          dataset_key: input.dataset_key,
        },
        {
          actor: session.userId,
          role: session.role,
          guildId: session.guildId,
          idempotencyKey: idem,
          origin: ADMIN_ORIGIN,
        }
      );
      const status = admitted.replayed ? 200 : 201;
      return json(
        {
          job_id: admitted.row.id,
          display_id: admitted.row.display_id,
          state: admitted.row.state,
          idempotent_replay: admitted.replayed,
          job: jobView(admitted.row),
        },
        { status }
      );
    }
  }

  if (input.dry_run) {
    return json({
      dry_run: true,
      valid: parsedManifest.issues.length === 0,
      issues: parsedManifest.issues,
      manifest: parsedManifest.manifest,
      manifest_hash: parsedManifest.hash,
      resolved_image: parsedManifest.image,
      image_digest: parsedManifest.digest,
    });
  }
  if (parsedManifest.issues.length) {
    throw error(422, `manifest invalid: ${parsedManifest.issues.join('; ')}`);
  }
  if (input.image_digest && input.image_digest.trim() !== parsedManifest.digest) {
    throw error(422, 'image digest does not match resolved runtime');
  }

  const m = parsedManifest.manifest;
  const vram =
    input.vram_gb_required ??
    (typeof m.params.vram_gb_required === 'number' ? Math.trunc(m.params.vram_gb_required) : 4);
  const needsBf16 = input.needs_bf16 ?? m.params.needs_bf16 === true;
  const allowedTrust = ['TRUSTED_SMOKE', 'REVIEWED_RESEARCH', 'DEDICATED_SECURE'];
  const trustProfile =
    input.trust_profile && allowedTrust.includes(input.trust_profile)
      ? input.trust_profile
      : m.kind === 'smoke'
        ? 'TRUSTED_SMOKE'
        : 'REVIEWED_RESEARCH';
  const now = new Date();
  const expiresAt = new Date(now.getTime() + m.max_runtime_minutes * 60_000);
  const displayId = await nextDisplayId();

  const [row] = await db
    .insert(jobs)
    .values({
      display_id: displayId,
      repo: input.repo,
      commit_sha: input.commit_sha ?? input.ref,
      manifest_json: JSON.stringify(m),
      manifest_hash: parsedManifest.hash,
      kind: m.kind,
      trust_profile: trustProfile,
      image: parsedManifest.image,
      image_digest: parsedManifest.digest,
      owner_discord_user_id: session.userId,
      guild_id: session.guildId,
      state: 'VALIDATING',
      state_machine: 'v1',
      priority: input.priority,
      resources: m.resources,
      vram_gb_required: vram,
      needs_bf16: needsBf16,
      created_at: now,
      updated_at: now,
      expires_at: expiresAt,
      expires_at_exceeded: false,
    })
    .returning();

  await recordJobEvent(
    row.id,
    'job.submitted',
    { from_state: null, to_state: 'VALIDATING', manifest_hash: parsedManifest.hash },
    session.userId
  );
  return json(
    { job_id: row.id, display_id: row.display_id, state: row.state, job: jobView(row) },
    { status: 201 }
  );
};

/** PATCH /api/v1/jobs — transition job state by job_id (ownership or privileged capability). */
export const PATCH: RequestHandler = async (event) => {
  let body: unknown;
  try {
    body = await event.request.json();
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const parsed = patchSchema.safeParse(body);
  if (!parsed.success) throw error(422, 'invalid body: requires { job_id, state }');
  const { job_id: jobId, state, priority } = parsed.data;

  const session = requireJobListRead(event);
  await assertNotSuspended(session.userId);
  const job = await getJobOr404(jobId);

  const privileged =
    hasCapability(session.role, 'jobs:approve') || hasCapability(session.role, 'jobs:cancel:any');
  if (session.userId !== job.owner_discord_user_id && !privileged) {
    throw error(403, 'forbidden');
  }
  // Dispatch/review transitions must go through /jobs/[id]/approve, /retry, /dispatch.
  if (
    !privileged ||
    ['APPROVED', 'WAITING_FOR_RESOURCES', 'QUEUED', 'STARTING', 'RUNNING'].includes(state)
  ) {
    throw error(409, 'use job actions endpoint for review/dispatch transitions');
  }
  if (!canTransition(job.state as never, state)) {
    throw error(409, `illegal transition ${job.state} -> ${state}`);
  }

  const updated = await transitionJob(job, state, {
    actor: session.userId,
    eventType: 'job.state_change',
    detail: priority !== undefined ? { priority } : {},
  });
  if (priority !== undefined) {
    await db.update(jobs).set({ priority }).where(eq(jobs.id, job.id));
  }
  return json({ job: jobView(updated) });
};
