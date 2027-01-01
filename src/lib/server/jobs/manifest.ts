/**
 * File: src/lib/server/jobs/manifest.ts
 * Purpose: Strict `cervantes.yaml` v1 manifest contract and runtime catalog:
 *          alias-only images, traversal-free paths, scalar params, bounded limits.
 * Backlinks: src/routes/api/v1/jobs/**, src/lib/server/jobs/service.ts
 * Last: 2025-12-30
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';

export const MANIFEST_MAX_BYTES = 64 * 1024;
export const MAX_RUNTIME_SMOKE_MINUTES = 10;
export const MAX_RUNTIME_TRAINING_MINUTES = 240;
export const MAX_CPU_CORES = 16;
export const MAX_RAM_GB = 64;

/** Runtime catalog: image alias -> pinned image@digest. Alias only in manifests. */
export const RUNTIME_CATALOG: Record<string, { image: string; digest: string }> = {
  'pytorch-2-7-cuda12': {
    image: 'pytorch/pytorch:2.7.1-cuda12.6-cudnn9-runtime',
    digest: 'sha256:2b59b1b91885677814f78be1f8df48a25d5dc952eb6580eaecfefca510f9afd3',
  },
};

export const ALLOWED_DATASETS = ['minigolfo-es-v1', 'minigolfo-ca-v1', 'synthetic-grid', 'synthetic-v1'] as const;

export interface RuntimeResolution {
  alias: string;
  image: string;
  digest: string;
}

/**
 * Resolve wizard runtime input against the catalog by exact match only:
 * alias, full image reference, or digest. Any other value is rejected.
 */
export function resolveRuntimeImage(
  image?: string | null,
  digest?: string | null,
): RuntimeResolution {
  const entries = Object.entries(RUNTIME_CATALOG);
  const cleanImage = image?.trim() || null;
  const cleanDigest = digest?.trim() || null;
  if (!cleanImage && !cleanDigest) {
    const [alias, runtime] = entries[0] ?? [];
    if (!alias || !runtime) throw new Error('runtime catalog is empty');
    return { alias, image: runtime.image, digest: runtime.digest };
  }

  let matched: [string, { image: string; digest: string }] | undefined;
  if (cleanImage) {
    matched = entries.find(
      ([alias, runtime]) =>
        cleanImage === alias || cleanImage === runtime.image || cleanImage === runtime.digest,
    );
    if (!matched) throw new Error(`unknown runtime image: ${cleanImage}`);
  }
  if (cleanDigest) {
    if (!cleanDigest.startsWith('sha256:')) throw new Error('image digest must be sha256');
    const digestMatch = entries.find(([, runtime]) => runtime.digest === cleanDigest);
    if (!digestMatch) throw new Error(`unknown runtime digest: ${cleanDigest}`);
    if (matched && matched[1].digest !== cleanDigest) throw new Error('image digest mismatch');
    matched = digestMatch;
  }
  if (!matched) throw new Error('runtime image could not be resolved');
  return { alias: matched[0], image: matched[1].image, digest: matched[1].digest };
}

const PATH_RE = /^[A-Za-z0-9._/-]+$/;
const IMAGE_ALIAS_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DATASET_RE = /^[a-z0-9][a-z0-9._/-]{0,127}$/;

function validRelativePath(p: string): boolean {
  if (!p || p.length > 256) return false;
  if (!PATH_RE.test(p)) return false;
  if (p.startsWith('/') || p.endsWith('/') || p.includes('..') || p.includes('*')) return false;
  return true;
}

const paramValue = z.union([z.string().max(256), z.number(), z.boolean()]);
const paramKey = z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/);

export const manifestSchema = z
  .strictObject({
    version: z.number().int().min(1).max(1).default(1),
    kind: z.enum(['smoke', 'training']),
    image: z.string().regex(IMAGE_ALIAS_RE),
    dataset: z
      .string()
      .refine((v) => DATASET_RE.test(v) && !v.includes('..'), 'dataset must be an allow-list label')
      .nullable()
      .optional(),
    entrypoint: z.string().min(1).max(256).refine(validRelativePath, 'path must be relative, traversal-free'),
    params: z.record(paramKey, paramValue).default({}),
    resources: z.strictObject({
      cpu: z.number().int().min(1).max(MAX_CPU_CORES),
      ram_gb: z.number().int().min(1).max(MAX_RAM_GB),
      gpu: z.number().int().min(1).max(1).default(1),
    }),
    max_runtime_minutes: z.number().int().min(1),
    checkpoints: z
      .array(z.string().refine(validRelativePath, 'path must be relative, traversal-free'))
      .max(5)
      .default([]),
    outputs: z
      .array(z.string().refine(validRelativePath, 'path must be relative, traversal-free'))
      .max(32)
      .default([]),
  })
  .superRefine((m, ctx) => {
    const cap = m.kind === 'smoke' ? MAX_RUNTIME_SMOKE_MINUTES : MAX_RUNTIME_TRAINING_MINUTES;
    if (m.max_runtime_minutes > cap) {
      ctx.addIssue({
        code: 'custom',
        path: ['max_runtime_minutes'],
        message: `max_runtime_minutes ${m.max_runtime_minutes} > ${cap} for kind ${m.kind}`,
      });
    }
  });

export type Manifest = z.infer<typeof manifestSchema>;

export interface ParsedManifest {
  manifest: Manifest;
  hash: string;
  image: string;
  digest: string;
  issues: string[];
}

/** Parse + validate a manifest object (already JSON-decoded). Throws on contract violation. */
export function parseManifest(input: unknown): ParsedManifest {
  // Jobs admitted through the admin path persist an internal idempotency hash
  // alongside the manifest; strip it before strict contract validation.
  const normalized =
    input && typeof input === 'object' && !Array.isArray(input)
      ? (() => {
          const { admission_hash: _internal, ...rest } = input as Record<string, unknown>;
          return rest;
        })()
      : input;
  const raw = JSON.stringify(normalized ?? null);
  if (raw.length > MANIFEST_MAX_BYTES) {
    throw new Error(`manifest exceeds ${MANIFEST_MAX_BYTES} bytes`);
  }
  const manifest = manifestSchema.parse(normalized);
  const runtime = RUNTIME_CATALOG[manifest.image];
  const issues: string[] = [];
  if (!runtime) issues.push(`unknown image alias: ${manifest.image}`);
  if (manifest.dataset && !(ALLOWED_DATASETS as readonly string[]).includes(manifest.dataset)) {
    issues.push(`dataset not allow-listed: ${manifest.dataset}`);
  }
  return {
    manifest,
    hash: manifestHash(manifest),
    image: runtime?.image ?? manifest.image,
    digest: runtime?.digest ?? 'unknown',
    issues,
  };
}

/** sha256 over normalized manifest JSON (sorted keys, no whitespace). */
export function manifestHash(manifest: Manifest): string {
  return createHash('sha256').update(stableJson(manifest)).digest('hex');
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .filter((k) => obj[k] !== undefined && obj[k] !== null)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}
