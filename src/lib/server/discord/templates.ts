/**
 * File: src/lib/server/discord/templates.ts
 * Purpose: Approved template resolution, typed param defaults/validation and
 *          read-only previews (manifest, limits, quota outcome, scheduling
 *          dry-run) for Discord research commands. No reservation, no writes.
 * Backlinks: src/lib/server/discord/research.ts, scripts/seed-db.js,
 *            src/lib/server/scheduler/policy.ts
 * Last: 2027-01-01
 */

import { and, eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { templateVersions } from '$lib/db/schema';
import { parseManifest, type Manifest } from '$lib/server/jobs/manifest';
import { selectWorkerForJob } from '$lib/server/scheduler/policy';
import type { TrustProfile } from '$lib/schemas/domain';

export interface TemplateVersion {
  name: string;
  version: string;
  params_schema: Record<string, unknown>;
  image: string;
  image_digest: string;
  approved_at: Date | null;
}

export interface ParamSpec {
  type: 'string' | 'integer' | 'number' | 'boolean' | 'object';
  enum?: Array<string | number | boolean>;
  minimum?: number;
  maximum?: number;
  default?: unknown;
  description?: string;
}

export interface TemplateDefaults {
  kind: 'smoke' | 'training';
  entrypoint: string;
  params: Record<string, unknown>;
  resources: { cpu: number; ram_gb: number; gpu: number };
  max_runtime_minutes: number;
  dataset: string | null;
  needs_bf16: boolean;
  vram_gb_required: number;
}

const SMOKE_TEMPLATE_DEFAULTS: Record<string, TemplateDefaults> = {
  'smoke-v1': {
    kind: 'smoke',
    entrypoint: 'train.py',
    params: { seed: 42, epochs: 1, synthetic: true },
    resources: { cpu: 2, ram_gb: 4, gpu: 1 },
    max_runtime_minutes: 5,
    dataset: 'synthetic-v1',
    needs_bf16: false,
    vram_gb_required: 1,
  },
};

export async function listApprovedTemplates(): Promise<TemplateVersion[]> {
  const rows = await db
    .select()
    .from(templateVersions)
    .orderBy(templateVersions.name, templateVersions.version);
  return rows
    .filter((r) => Boolean(r.approved_at))
    .map((r) => ({
      name: r.name,
      version: r.version,
      params_schema: (r.params_schema ?? {}) as Record<string, unknown>,
      image: r.image,
      image_digest: r.image_digest,
      approved_at: r.approved_at,
    }));
}

export async function getApprovedTemplate(name: string, version: string): Promise<TemplateVersion> {
  const [row] = await db
    .select()
    .from(templateVersions)
    .where(and(eq(templateVersions.name, name), eq(templateVersions.version, version)))
    .limit(1);
  if (!row) throw new Error(`unknown template ${name}@${version}`);
  if (!row.approved_at) throw new Error(`template ${name}@${version} is not approved`);
  return {
    name: row.name,
    version: row.version,
    params_schema: (row.params_schema ?? {}) as Record<string, unknown>,
    image: row.image,
    image_digest: row.image_digest,
    approved_at: row.approved_at,
  };
}

export function defaultsForTemplate(template: TemplateVersion): TemplateDefaults {
  const fixture = SMOKE_TEMPLATE_DEFAULTS[template.name];
  if (fixture) return structuredClone(fixture);
  const schema = template.params_schema;
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const params: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(props)) {
    if (spec?.default !== undefined) params[key] = spec.default;
  }
  return {
    kind: 'training',
    entrypoint: 'train.py',
    params,
    resources: { cpu: 2, ram_gb: 8, gpu: 1 },
    max_runtime_minutes: 30,
    dataset: null,
    needs_bf16: true,
    vram_gb_required: 12,
  };
}

export interface ParamValidationIssue {
  param: string;
  message: string;
}

/** Validate CLI overrides against the template's params_schema and defaults. */
export function validateParams(
  template: TemplateVersion,
  defaults: TemplateDefaults,
  overrides: Record<string, string>,
): { params: Record<string, unknown>; issues: ParamValidationIssue[] } {
  const props = ((template.params_schema.properties ?? {}) as Record<string, Record<string, unknown>>);
  const merged: Record<string, unknown> = { ...defaults.params };
  const issues: ParamValidationIssue[] = [];
  for (const [key, raw] of Object.entries(overrides)) {
    const spec = props[key];
    if (!spec) {
      // Fixture templates accept only their declared keys.
      if (Object.keys(props).length > 0 && !['seed', 'epochs', 'synthetic'].includes(key)) {
        issues.push({ param: key, message: 'unknown parameter' });
        continue;
      }
      merged[key] = raw;
      continue;
    }
    const type = typeof spec.type === 'string' ? spec.type : undefined;
    if (type === 'integer' || type === 'number') {
      const value = Number(raw);
      if (!Number.isFinite(value)) {
        issues.push({ param: key, message: 'must be a number' });
        continue;
      }
      const min = typeof spec.minimum === 'number' ? spec.minimum : undefined;
      const max = typeof spec.maximum === 'number' ? spec.maximum : undefined;
      if ((min !== undefined && value < min) || (max !== undefined && value > max)) {
        issues.push({ param: key, message: `must be within [${min ?? '-inf'}, ${max ?? 'inf'}]` });
        continue;
      }
      if (type === 'integer' && !Number.isInteger(value)) {
        issues.push({ param: key, message: 'must be an integer' });
        continue;
      }
      merged[key] = value;
    } else if (type === 'boolean') {
      if (raw === 'true' || raw === 'false') merged[key] = raw === 'true';
      else issues.push({ param: key, message: 'must be true or false' });
    } else if (Array.isArray(spec.enum)) {
      if (spec.enum.includes(raw)) merged[key] = raw;
      else issues.push({ param: key, message: `must be one of ${spec.enum.join(', ')}` });
    } else {
      merged[key] = raw;
    }
  }
  if (template.name === 'smoke-v1') {
    const allowed = ['seed', 'epochs', 'synthetic'];
    for (const key of Object.keys(merged)) {
      if (!allowed.includes(key)) {
        issues.push({ param: key, message: 'unknown parameter for smoke-v1' });
      }
    }
  }
  return { params: merged, issues };
}

export interface PreviewResult {
  template: { name: string; version: string };
  manifest: Manifest;
  manifest_hash: string;
  image: string;
  image_digest: string;
  issues: string[];
  trust_profile: TrustProfile;
  vram_gb_required: number;
  needs_bf16: boolean;
  quota: { active_jobs: number; max_active_jobs: number; outcome: 'allowed' | 'exceeded' };
  scheduling: {
    outcome: 'assignable' | 'queued';
    reason: string;
    detail: string;
    worker_name: string | null;
    worker_queue: string | null;
  };
}

/**
 * Build a read-only preview for a template + params. Reserves nothing and
 * writes nothing; scheduling uses the deterministic policy against current
 * inventory and reservations.
 */
export async function previewTemplate(input: {
  template: TemplateVersion;
  defaults: TemplateDefaults;
  overrides: Record<string, string>;
  ownerId: string;
  project: string;
  activeJobs: number;
  maxActiveJobs: number;
  maxRuntimeMinutes: number;
}): Promise<PreviewResult> {
  const { params, issues: paramIssues } = validateParams(input.template, input.defaults, input.overrides);
  const runtimeMinutes = Math.min(input.defaults.max_runtime_minutes, input.maxRuntimeMinutes);
  const manifestCandidate: Record<string, unknown> = {
    version: 1,
    kind: input.defaults.kind,
    image: 'pytorch-2-7-cuda12',
    entrypoint: input.defaults.entrypoint,
    dataset: input.defaults.dataset,
    params,
    resources: input.defaults.resources,
    max_runtime_minutes: runtimeMinutes,
  };
  let parsed;
  try {
    parsed = parseManifest(manifestCandidate);
  } catch (e) {
    return {
      template: { name: input.template.name, version: input.template.version },
      manifest: manifestCandidate as unknown as Manifest,
      manifest_hash: '',
      image: input.template.image,
      image_digest: input.template.image_digest,
      issues: [...paramIssues.map((i) => `${i.param}: ${i.message}`), e instanceof Error ? e.message : String(e)],
      trust_profile: 'TRUSTED_SMOKE',
      vram_gb_required: input.defaults.vram_gb_required,
      needs_bf16: input.defaults.needs_bf16,
      quota: {
        active_jobs: input.activeJobs,
        max_active_jobs: input.maxActiveJobs,
        outcome: input.activeJobs >= input.maxActiveJobs ? 'exceeded' : 'allowed',
      },
      scheduling: {
        outcome: 'queued',
        reason: 'invalid-manifest',
        detail: 'fix parameter issues before scheduling',
        worker_name: null,
        worker_queue: null,
      },
    };
  }
  const trustProfile: TrustProfile = input.defaults.kind === 'smoke' ? 'TRUSTED_SMOKE' : 'REVIEWED_RESEARCH';
  const quotaExceeded = input.activeJobs >= input.maxActiveJobs;
  const selection = await selectWorkerForJob(
    {
      job_id: 'preview',
      owner_discord_id: input.ownerId,
      needs_bf16: input.defaults.needs_bf16,
      vram_gb_required: input.defaults.vram_gb_required,
      trust_profile: trustProfile,
      dataset: input.defaults.dataset,
    },
    {
      quota: { active_jobs: input.activeJobs, max_active_jobs: input.maxActiveJobs },
    },
  );
  const preview = parseManifest(parsed.manifest);
  const issues = [
    ...preview.issues,
    ...paramIssues.map((i) => `${i.param}: ${i.message}`),
  ];
  if (runtimeMinutes < input.defaults.max_runtime_minutes) {
    issues.push(
      `max_runtime_minutes clamped to ${runtimeMinutes} by project/DEV policy (requested ${input.defaults.max_runtime_minutes})`,
    );
  }
  return {
    template: { name: input.template.name, version: input.template.version },
    manifest: parsed.manifest,
    manifest_hash: preview.hash,
    image: preview.image,
    image_digest: preview.digest,
    issues,
    trust_profile: trustProfile,
    vram_gb_required: input.defaults.vram_gb_required,
    needs_bf16: input.defaults.needs_bf16,
    quota: {
      active_jobs: input.activeJobs,
      max_active_jobs: input.maxActiveJobs,
      outcome: quotaExceeded ? 'exceeded' : 'allowed',
    },
    scheduling: {
      outcome: selection.worker ? 'assignable' : 'queued',
      reason: selection.reason,
      detail: selection.detail,
      worker_name: selection.worker?.name ?? null,
      worker_queue: selection.worker?.queue ?? null,
    },
  };
}
