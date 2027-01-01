/**
 * File: src/lib/server/clearml/metrics.ts
 * Purpose: ClearML task metrics — compatible latest-scalar reads plus strict
 *          `sandbox-smoke-v1` log fallback with bounds and task provenance.
 * Backlinks: consumed by src/lib/server/runs/service.ts, tests/clearml-metrics.test.ts
 * Last: 2027-01-01
 */

import { z } from 'zod';
import { ClearMLError, ClearMLClient, getClearMLClient, unwrap } from './client';

/** ClearML scalar metric series: metric name -> variants -> [[value, timestamp], ...]. */
export const metricSeriesSchema = z.record(
  z.string(),
  z.record(
    z.string(),
    z.array(z.tuple([z.union([z.number(), z.string()]), z.number()]))
  )
);
export type MetricSeries = z.infer<typeof metricSeriesSchema>;

/** Scalar map: metric name -> finite number. */
export const scalarMetricsSchema = z.record(z.string(), z.union([z.number(), z.string()]));
export type ScalarMetrics = z.infer<typeof scalarMetricsSchema>;

export interface MetricsQuery {
  /** Metric names; omit for all. */
  metrics?: string[];
  /** Variant names (e.g. plot titles); omit for last. */
  variants?: string[];
  /** Maximum samples per series. */
  samples?: number;
}

const scalarVariantsResponseSchema = unwrap(z.object({ metrics: z.unknown() }).loose());
const scalarSeriesResponseSchema = unwrap(z.object({ metrics: z.record(z.string(), z.unknown()).nullable() }).loose());
const taskLogResponseSchema = unwrap(
  z.object({
    events: z.array(z.unknown()).nullable().optional(),
    scroll_id: z.string().nullable().optional(),
  }).loose()
);

export const MAX_METRIC_ABS = 1_000_000_000_000;
export const MAX_LOG_PAGES = 4;
export const MAX_LOG_EVENTS = 2000;
export const MAX_LOG_BYTES = 512 * 1024;
export const MAX_LOG_LINE_BYTES = 256 * 1024;
const LOG_PAGE_SIZE = 500;
const SMOKE_CONTRACT = 'sandbox-smoke-v1';

const HASH_64_RE = /^[0-9a-f]{64}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

export interface TaskMetricExpectation {
  taskId: string;
  runDisplayId: string;
  headSha: string;
  repositoryId: string;
  profileName: string;
  profileVersion: string;
  attemptMarker: string;
  imageDigest: string;
  taskTags: readonly string[];
}

export interface ValidatedMetricProvenance {
  contract: 'sandbox-smoke-v1';
  taskId: string;
  runDisplayId: string;
  headSha: string;
  repositoryId: string;
  profileName: string;
  profileVersion: string;
  attemptMarker: string;
  commitSha: string;
  imageDigest: string;
  sourceSha256Self: string;
  variantSha256: string;
  /** True only when the payload carries the concrete expected value, not "unknown". */
  commitShaVerified: boolean;
  imageDigestVerified: boolean;
}

export type ValidatedTaskMetrics =
  | {
      status: 'ok';
      source: 'scalar' | 'log';
      metrics: Record<string, number>;
      provenance: ValidatedMetricProvenance | null;
    }
  | {
      status: 'missing';
      reason:
        | 'no_structured_metrics'
        | 'contract_rejected'
        | 'provenance_rejected'
        | 'metrics_invalid'
        | 'not_found';
      detail?: string;
    }
  | {
      status: 'transport_error';
      endpoint: string;
      httpStatus: number | null;
      error: unknown;
    };

function requiredTags(expected: TaskMetricExpectation): string[] {
  return [
    `ventero_run:${expected.runDisplayId}`,
    `ventero_sha:${expected.headSha}`,
    `ventero_repo:${expected.repositoryId}`,
    `ventero_profile:${expected.profileName}@${expected.profileVersion}`,
    `ventero_marker:${expected.attemptMarker}`,
  ];
}

function validateExpectation(expected: TaskMetricExpectation): string | null {
  if (!expected.taskId.trim()) return 'task id is empty';
  if (!expected.runDisplayId.trim()) return 'run display id is empty';
  if (!COMMIT_RE.test(expected.headSha)) return 'expected head SHA is not a 40-char commit';
  if (expected.imageDigest !== 'unknown' && !DIGEST_RE.test(expected.imageDigest)) {
    return 'expected image digest is not sha256:<64 hex>';
  }
  if (!expected.repositoryId.trim()) return 'repository id is empty';
  if (!expected.profileName.trim() || !expected.profileVersion.trim()) return 'profile identity is empty';
  if (!expected.attemptMarker.trim()) return 'attempt marker is empty';
  const tags = new Set(expected.taskTags);
  const missing = requiredTags(expected).find((tag) => !tags.has(tag));
  return missing ? `missing task tag ${missing}` : null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function bounded(value: unknown, min: number, max: number): number | null {
  if (!isFiniteNumber(value) || value < min || value > max) return null;
  return value;
}

interface StructuredMetricRule {
  min: number;
  max: number;
  integer?: boolean;
}

// Explicit contract metrics and bounds for sandbox-smoke-v1. Unknown fields are
// ignored; a present known field must be finite and in range.
const STRUCTURED_METRIC_RULES: Record<string, StructuredMetricRule> = {
  eval_loss: { min: 0, max: 1_000_000 },
  final_train_loss: { min: 0, max: 1_000_000 },
  samples_per_second: { min: 0, max: 1_000_000_000 },
  samples_processed: { min: 0, max: 1_000_000_000_000, integer: true },
  steps: { min: 1, max: 1_000_000_000, integer: true },
  params: { min: 0, max: 1_000_000_000_000, integer: true },
  duration_seconds: { min: Number.EPSILON, max: 1_000_000 },
  peak_vram_bytes: { min: 0, max: 1_000_000_000_000, integer: true },
  seed: { min: -1_000_000_000, max: 1_000_000_000, integer: true },
};

/** Extract finite numeric metrics from the real `events.get_task_latest_scalar_values` shape. */
export function parseLatestScalarMetrics(payload: unknown): Record<string, number> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const metrics = (payload as Record<string, unknown>).metrics;
  if (!Array.isArray(metrics)) return {};
  const values = new Map<string, number | null>();
  for (const entry of metrics) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name || !Array.isArray(item.variants)) continue;
    let chosen: number | null = null;
    let ambiguous = false;
    for (const variant of item.variants) {
      if (!variant || typeof variant !== 'object' || Array.isArray(variant)) continue;
      const value = bounded((variant as Record<string, unknown>).last_value, -MAX_METRIC_ABS, MAX_METRIC_ABS);
      if (value === null) continue;
      if (chosen === null) chosen = value;
      else if (chosen !== value) ambiguous = true;
    }
    values.set(name, ambiguous ? null : chosen);
  }
  const out: Record<string, number> = {};
  for (const [name, value] of values) {
    if (value !== null) out[name] = value;
  }
  return out;
}

export type StructuredMetricsParse =
  | { kind: 'ok'; metrics: Record<string, number>; provenance: ValidatedMetricProvenance }
  | { kind: 'missing'; reason: 'no_structured_metrics' | 'contract_rejected' | 'provenance_rejected' | 'metrics_invalid'; detail?: string };

function validateStructuredPayload(payload: unknown, expected: TaskMetricExpectation): StructuredMetricsParse {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { kind: 'missing', reason: 'contract_rejected', detail: 'payload is not an object' };
  }
  const p = payload as Record<string, unknown>;
  if (p.contract !== SMOKE_CONTRACT) {
    return { kind: 'missing', reason: 'contract_rejected', detail: 'contract is not sandbox-smoke-v1' };
  }
  const provenanceRaw = p.provenance;
  if (!provenanceRaw || typeof provenanceRaw !== 'object' || Array.isArray(provenanceRaw)) {
    return { kind: 'missing', reason: 'provenance_rejected', detail: 'provenance object missing' };
  }
  const prov = provenanceRaw as Record<string, unknown>;
  const sourceSha = typeof prov.source_sha256_self === 'string' ? prov.source_sha256_self : '';
  const variantSha = typeof prov.variant_sha256 === 'string' ? prov.variant_sha256 : '';
  if (!HASH_64_RE.test(sourceSha)) {
    return { kind: 'missing', reason: 'provenance_rejected', detail: 'provenance.source_sha256_self invalid' };
  }
  if (!HASH_64_RE.test(variantSha)) {
    return { kind: 'missing', reason: 'provenance_rejected', detail: 'provenance.variant_sha256 invalid' };
  }
  const commitSha = typeof p.commit_sha === 'string' ? p.commit_sha : '';
  let commitShaVerified = false;
  if (commitSha === expected.headSha) commitShaVerified = true;
  else if (commitSha !== 'unknown') {
    return { kind: 'missing', reason: 'provenance_rejected', detail: 'commit_sha does not match expected head SHA' };
  }
  const imageDigest = typeof prov.image_digest === 'string' ? prov.image_digest : '';
  let imageDigestVerified = false;
  if (imageDigest !== 'unknown' && !DIGEST_RE.test(imageDigest)) {
    return { kind: 'missing', reason: 'provenance_rejected', detail: 'image_digest is not sha256:<64 hex>' };
  }
  if (DIGEST_RE.test(expected.imageDigest)) {
    if (imageDigest === expected.imageDigest) imageDigestVerified = true;
    else if (imageDigest !== 'unknown') {
      return { kind: 'missing', reason: 'provenance_rejected', detail: 'image_digest does not match expected digest' };
    }
  } else if (imageDigest !== 'unknown') {
    return { kind: 'missing', reason: 'provenance_rejected', detail: 'expected image digest is unavailable for verification' };
  }

  const metrics: Record<string, number> = {};
  for (const [name, rule] of Object.entries(STRUCTURED_METRIC_RULES)) {
    if (!(name in p)) continue;
    const raw = p[name];
    if (rule.integer && (typeof raw !== 'number' || !Number.isInteger(raw))) {
      return { kind: 'missing', reason: 'metrics_invalid', detail: `${name} must be an integer` };
    }
    const value = bounded(raw, rule.min, rule.max);
    if (value === null) {
      return { kind: 'missing', reason: 'metrics_invalid', detail: `${name} is not finite or out of bounds` };
    }
    metrics[name] = value;
  }
  if (!('eval_loss' in metrics) || !('final_train_loss' in metrics)) {
    return { kind: 'missing', reason: 'metrics_invalid', detail: 'required loss metrics missing' };
  }

  return {
    kind: 'ok',
    metrics,
    provenance: {
      contract: SMOKE_CONTRACT,
      taskId: expected.taskId,
      runDisplayId: expected.runDisplayId,
      headSha: expected.headSha,
      repositoryId: expected.repositoryId,
      profileName: expected.profileName,
      profileVersion: expected.profileVersion,
      attemptMarker: expected.attemptMarker,
      commitSha,
      imageDigest,
      sourceSha256Self: sourceSha,
      variantSha256: variantSha,
      commitShaVerified,
      imageDigestVerified,
    },
  };
}

/** Return the first balanced JSON object in `s` (starts at '{'), or null. */
function extractLeadingJsonObject(s: string): string | null {
  if (!s.startsWith('{')) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return s.slice(0, i + 1);
    }
  }
  return null;
}

function parseStructuredText(text: string, expected: TaskMetricExpectation): StructuredMetricsParse {
  const lines = text.split(/\r?\n/);
  let contractRejected: StructuredMetricsParse | null = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    // A split console line may be followed on the same reconstructed line by
    // the next log chunk; the payload is the first balanced JSON object.
    const trimmed = lines[i].trim();
    const line = extractLeadingJsonObject(trimmed);
    if (!line) continue;
    if (Buffer.byteLength(line, 'utf-8') > MAX_LOG_LINE_BYTES) {
      return { kind: 'missing', reason: 'metrics_invalid', detail: 'structured log line exceeds size bound' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const record = parsed as Record<string, unknown>;
    if (!('contract' in record)) continue;
    if (record.contract !== SMOKE_CONTRACT) {
      if (contractRejected === null) {
        contractRejected = { kind: 'missing', reason: 'contract_rejected', detail: 'structured JSON has another contract' };
      }
      continue;
    }
    return validateStructuredPayload(parsed, expected);
  }
  return contractRejected ?? { kind: 'missing', reason: 'no_structured_metrics' };
}

/** Pure parser for bounded ClearML log events (newest-first or oldest-first input). */
export function parseStructuredMetricsFromLogEvents(
  events: readonly unknown[],
  expected: TaskMetricExpectation,
  order: 'asc' | 'desc' = 'desc'
): StructuredMetricsParse {
  const invalid = validateExpectation(expected);
  if (invalid) return { kind: 'missing', reason: 'provenance_rejected', detail: invalid };
  const chunks: string[] = [];
  let totalBytes = 0;
  const ordered = order === 'desc' ? [...events].reverse() : events;
  for (const raw of ordered) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const event = raw as Record<string, unknown>;
    if (event.type !== 'log') continue;
    if (typeof event.task === 'string' && event.task !== expected.taskId) continue;
    if (typeof event.msg !== 'string') continue;
    const size = Buffer.byteLength(event.msg, 'utf8');
    if (totalBytes + size > MAX_LOG_BYTES) {
      return { kind: 'missing', reason: 'metrics_invalid', detail: 'log stream exceeds size bound' };
    }
    totalBytes += size;
    chunks.push(event.msg);
  }
  if (!chunks.length) return { kind: 'missing', reason: 'no_structured_metrics' };
  return parseStructuredText(chunks.join(''), expected);
}

function transportOutcome(endpoint: string, error: unknown): ValidatedTaskMetrics {
  if (error instanceof ClearMLError) {
    return { status: 'transport_error', endpoint, httpStatus: error.status, error };
  }
  return { status: 'transport_error', endpoint, httpStatus: null, error };
}

/**
 * Read validated ClearML metrics for a task. Tries compatible latest scalar
 * values; when absent (including HTTP 404), falls back to strict
 * `sandbox-smoke-v1` JSON in `events.get_task_log`. Transport failures stay
 * distinct from missing evidence.
 */
export async function readValidatedTaskMetrics(
  expected: TaskMetricExpectation,
  client: ClearMLClient = getClearMLClient()
): Promise<ValidatedTaskMetrics> {
  const invalid = validateExpectation(expected);
  if (invalid) return { status: 'missing', reason: 'provenance_rejected', detail: invalid };

  const scalarEndpoint = 'events.get_task_latest_scalar_values';
  try {
    const scalarResponse = await client.request(scalarEndpoint, { task: expected.taskId }, scalarVariantsResponseSchema);
    const scalar = parseLatestScalarMetrics(scalarResponse);
    if (Object.keys(scalar).length) {
      return { status: 'ok', source: 'scalar', metrics: scalar, provenance: null };
    }
  } catch (error) {
    if (!(error instanceof ClearMLError) || error.status !== 404) return transportOutcome(scalarEndpoint, error);
  }

  const logEndpoint = 'events.get_task_log';
  try {
    const chunks: string[] = [];
    let scrollId: string | null = null;
    let count = 0;
    let totalBytes = 0;
    for (let page = 0; page < MAX_LOG_PAGES; page += 1) {
      const body: Record<string, unknown> = {
        task: expected.taskId,
        order: 'desc',
        from: 'tail',
        batch_size: LOG_PAGE_SIZE,
      };
      if (scrollId) body.scroll_id = scrollId;
      const response = await client.request(logEndpoint, body, taskLogResponseSchema);
      const events = Array.isArray(response.events) ? response.events : [];
      for (let i = 0; i < events.length && count < MAX_LOG_EVENTS; i += 1) {
        const raw = events[i];
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const event = raw as Record<string, unknown>;
        if (event.type !== 'log') continue;
        if (typeof event.task === 'string' && event.task !== expected.taskId) continue;
        if (typeof event.msg !== 'string') continue;
        const size = Buffer.byteLength(event.msg, 'utf8');
        if (totalBytes + size > MAX_LOG_BYTES) break;
        totalBytes += size;
        chunks.push(event.msg);
        count += 1;
      }
      scrollId = typeof response.scroll_id === 'string' && response.scroll_id ? response.scroll_id : null;
      if (!scrollId || !events.length || count >= MAX_LOG_EVENTS || totalBytes >= MAX_LOG_BYTES) break;
    }
    if (!chunks.length) return { status: 'missing', reason: 'no_structured_metrics' };
    chunks.reverse();
    const parsed = parseStructuredText(chunks.join(''), expected);
    if (parsed.kind === 'ok') {
      return { status: 'ok', source: 'log', metrics: parsed.metrics, provenance: parsed.provenance };
    }
    return { status: 'missing', reason: parsed.reason, ...(parsed.detail ? { detail: parsed.detail } : {}) };
  } catch (error) {
    if (error instanceof ClearMLError && (error.status === 404 || error.status === 204)) {
      return { status: 'missing', reason: 'not_found' };
    }
    return transportOutcome(logEndpoint, error);
  }
}

/**
 * Fetch scalar series values for a task.
 * Endpoint: `events.get_scalar_metrics_and_variants` (compatible ClearML 2.5 API).
 */
export async function getTaskScalarMetrics(
  taskId: string,
  query: MetricsQuery = {},
  client: ClearMLClient = getClearMLClient()
): Promise<MetricSeries> {
  const result = await client.request(
    'events.get_scalar_metrics_and_variants',
    { task: taskId },
    scalarSeriesResponseSchema
  );
  const out: MetricSeries = {};
  const raw = result.metrics ?? {};
  for (const [name, variantsRaw] of Object.entries(raw)) {
    if (!variantsRaw || typeof variantsRaw !== 'object' || Array.isArray(variantsRaw)) continue;
    const variants: Record<string, Array<[number | string, number]>> = {};
    for (const [variant, samplesRaw] of Object.entries(variantsRaw as Record<string, unknown>)) {
      if (query.variants && !query.variants.includes(variant)) continue;
      if (!Array.isArray(samplesRaw)) continue;
      const samples: Array<[number | string, number]> = [];
      for (const sample of samplesRaw) {
        if (!Array.isArray(sample) || sample.length < 2) continue;
        const [value, timestamp] = sample;
        if ((typeof value !== 'number' && typeof value !== 'string') || !isFiniteNumber(timestamp)) continue;
        if (typeof value === 'number' && !Number.isFinite(value)) continue;
        samples.push([value, timestamp]);
      }
      if (query.samples !== undefined) samples.splice(Math.max(0, query.samples));
      if (samples.length) variants[variant] = samples;
    }
    if (Object.keys(variants).length && (!query.metrics || query.metrics.includes(name))) {
      out[name] = variants;
    }
  }
  return out;
}

/**
 * Fetch the latest scalar values for a task.
 * Endpoint: `events.get_task_latest_scalar_values` (compatible ClearML 2.5 API).
 * Only finite numeric values are returned.
 */
export async function getTaskScalarMetricsLastValues(
  taskId: string,
  _query: MetricsQuery = {},
  client: ClearMLClient = getClearMLClient()
): Promise<ScalarMetrics> {
  const result = await client.request(
    'events.get_task_latest_scalar_values',
    { task: taskId },
    scalarVariantsResponseSchema
  );
  return parseLatestScalarMetrics(result);
}

export interface MetricChartPoint {
  name: string;
  series: string;
  value: number;
  timestamp: number;
}

/** Flatten nested series into chart-ready points sorted by timestamp. */
export function flattenMetricSeries(series: MetricSeries): MetricChartPoint[] {
  const points: MetricChartPoint[] = [];
  for (const [name, variants] of Object.entries(series)) {
    for (const [variant, samples] of Object.entries(variants)) {
      for (const [value, timestamp] of samples) {
        points.push({ name, series: variant, value: Number(value), timestamp });
      }
    }
  }
  return points.sort((a, b) => a.timestamp - b.timestamp);
}
