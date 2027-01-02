/**
 * File: src/lib/schemas/queue-manifest.ts
 * Purpose: Strict `.ventero/queue.yaml` v1 PR manifest contract — flat YAML
 *          mapping with only the five declarative keys. Queue selection and
 *          runtime cap only; image/entrypoint must match the approved profile.
 * Backlinks: contracts/queue-manifest/README.md, src/lib/server/queues/manifest.ts
 */

import { z } from 'zod';
import { MAX_RUNTIME_TRAINING_MINUTES } from '$lib/server/jobs/manifest';

export const QUEUE_MANIFEST_PATH = '.ventero/queue.yaml';
export const QUEUE_MANIFEST_MAX_BYTES = 4 * 1024;

const QUEUE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const IMAGE_ALIAS_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PATH_RE = /^[A-Za-z0-9._/-]+$/;

function validRelativePath(p: string): boolean {
  return (
    p.length > 0 &&
    p.length <= 256 &&
    PATH_RE.test(p) &&
    !p.startsWith('/') &&
    !p.endsWith('/') &&
    !p.includes('..') &&
    !p.includes('*')
  );
}

export const queueManifestSchema = z
  .strictObject({
    version: z.literal(1),
    queue: z.string().regex(QUEUE_NAME_RE, 'queue must be a ClearML queue name'),
    image: z.string().regex(IMAGE_ALIAS_RE, 'image must be an approved runtime alias'),
    entrypoint: z
      .string()
      .min(1)
      .max(256)
      .refine(validRelativePath, 'entrypoint must be relative and traversal-free'),
    max_runtime_minutes: z.number().int().min(1).max(MAX_RUNTIME_TRAINING_MINUTES),
  })
  .strict();

export type QueueManifest = z.infer<typeof queueManifestSchema>;

export class QueueManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QueueManifestError';
  }
}

/**
 * Parse the strict flat YAML subset: one `key: scalar` per line, `#` comments
 * (outside quotes), single/double-quoted strings, unquoted scalars, integers.
 * Nested mappings, lists, anchors, tabs and unknown keys fail closed.
 */
export function parseQueueManifestYaml(text: string): QueueManifest {
  if (Buffer.byteLength(text, 'utf8') > QUEUE_MANIFEST_MAX_BYTES) {
    throw new QueueManifestError(`manifest exceeds ${QUEUE_MANIFEST_MAX_BYTES} bytes`);
  }
  const raw: Record<string, unknown> = {};
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.includes('\t')) throw new QueueManifestError(`line ${i + 1}: tabs are not allowed`);
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^\s/.test(line)) throw new QueueManifestError(`line ${i + 1}: nested YAML is not supported`);
    if (trimmed.startsWith('-')) throw new QueueManifestError(`line ${i + 1}: lists are not supported`);
    const idx = line.indexOf(':');
    if (idx <= 0) throw new QueueManifestError(`line ${i + 1}: expected key: value`);
    const key = line.slice(0, idx).trim();
    if (!/^[a-z_][a-z0-9_]*$/.test(key)) throw new QueueManifestError(`line ${i + 1}: invalid key ${key}`);
    if (Object.hasOwn(raw, key)) throw new QueueManifestError(`line ${i + 1}: duplicate key ${key}`);
    let value = stripComment(line.slice(idx + 1)).trim();
    if (!value) throw new QueueManifestError(`line ${i + 1}: missing value for ${key}`);
    if (value.startsWith('{') || value.startsWith('[') || value.startsWith('&') || value.startsWith('*')) {
      throw new QueueManifestError(`line ${i + 1}: only scalar values are supported`);
    }
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      const quote = value[0];
      if (value.length < 2 || !value.endsWith(quote)) {
        throw new QueueManifestError(`line ${i + 1}: unterminated quoted string`);
      }
      value = value.slice(1, -1);
      if (quote === '"' && value.includes('\\')) {
        throw new QueueManifestError(`line ${i + 1}: escape sequences are not supported`);
      }
    }
    if (/^-?\d+$/.test(value)) raw[key] = Number.parseInt(value, 10);
    else if (value === 'true') raw[key] = true;
    else if (value === 'false') raw[key] = false;
    else raw[key] = value;
  }
  const parsed = queueManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'manifest'}: ${issue.message}`);
    throw new QueueManifestError(issues.join('; '));
  }
  return parsed.data;
}

function stripComment(value: string): string {
  let quote: string | null = null;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') return value.slice(0, i);
  }
  return value;
}
