/**
 * File: tests/clearml-metrics.test.ts
 * Purpose: Deterministic regression checks for validated ClearML metrics:
 *          compatible scalar reads, strict sandbox-smoke-v1 log fallback with
 *          split chunks/provenance/bounds, and missing vs transport outcomes.
 * Backlinks: src/lib/server/clearml/metrics.ts
 * Last: 2027-01-01
 */

import { describe, expect, it } from 'vitest';
import { ClearMLError, type ClearMLClient } from '$lib/server/clearml/client';
import {
  parseLatestScalarMetrics,
  parseStructuredMetricsFromLogEvents,
  readValidatedTaskMetrics,
  type TaskMetricExpectation,
} from '$lib/server/clearml/metrics';

const TASK_ID = '975ec2e6ea884442a456b76cc2520f7c';
const HEAD_SHA = '5afb78c032f58580d9e45552d9fdc9d18ae6e89e';
const DIGEST = 'sha256:76d041085bc6c3f4c3362f594d8dfd8bfa679e00b6f8bd5282f25ef419d44750';

const expected: TaskMetricExpectation = {
  taskId: TASK_ID,
  runDisplayId: 'V-1179',
  headSha: HEAD_SHA,
  repositoryId: '1520761492',
  profileName: 'lab-smoke',
  profileVersion: '5afb78c032',
  attemptMarker: 'ventero:e0ced5f7-98c7-481b-80ac-fe00ed525c88:1',
  imageDigest: DIGEST,
  taskTags: [
    'ventero_marker:ventero:e0ced5f7-98c7-481b-80ac-fe00ed525c88:1',
    'ventero_pr:1',
    'ventero_profile:lab-smoke@5afb78c032',
    'ventero_repo:1520761492',
    'ventero_run:V-1179',
    `ventero_sha:${HEAD_SHA}`,
  ],
};

const payload = (patch: Record<string, unknown> = {}) => ({
  contract: 'sandbox-smoke-v1',
  commit_sha: 'unknown',
  eval_loss: 4.72776460647583,
  final_train_loss: 3.6268386840820312,
  steps: 20,
  params: 872,
  samples_processed: 5120,
  samples_per_second: 30512.18,
  duration_seconds: 0.1736,
  peak_vram_bytes: 68287488,
  seed: 1337,
  provenance: {
    image_digest: 'unknown',
    source_sha256_self: '7fadca5a44429512a56b7e6d0387b1914e691cdf18dcb64dbc063c635b35d958',
    variant_sha256: '404a7ad0a6b9a4c174e7173781a36f3efb050419ca96888ce3644094363dd54c',
  },
  ...patch,
});

const logEvent = (msg: string, patch: Record<string, unknown> = {}) => ({
  type: 'log',
  task: TASK_ID,
  level: 'info',
  worker: 'Israfel:gpu0',
  msg,
  timestamp: 1,
  ...patch,
});

function stubClient(handler: (endpoint: string, body: unknown, schema: { parse: (v: unknown) => unknown }) => unknown): ClearMLClient {
  return {
    request: async (endpoint: string, body: unknown, schema: { parse: (v: unknown) => unknown }) => {
      const response = handler(endpoint, body, schema);
      if (response instanceof Error) throw response;
      return schema.parse(response);
    },
  } as unknown as ClearMLClient;
}

describe('ClearML latest scalar parsing', () => {
  it('extracts finite numeric last values from compatible response shape', () => {
    const parsed = parseLatestScalarMetrics({
      metrics: [
        { name: 'eval_loss', variants: [{ name: 'validation', last_value: 1.25 }] },
        { name: 'bad_type', variants: [{ name: 'v', last_value: '3' }] },
        { name: 'nonfinite', variants: [{ name: 'v', last_value: Number.POSITIVE_INFINITY }] },
        { name: 'out_of_bounds', variants: [{ name: 'v', last_value: 1e20 }] },
        { name: 'ambiguous', variants: [{ name: 'a', last_value: 1 }, { name: 'b', last_value: 2 }] },
        { name: 'same_dup', variants: [{ name: 'a', last_value: 4 }, { name: 'b', last_value: 4 }] },
      ],
    });
    expect(parsed).toEqual({ eval_loss: 1.25, same_dup: 4 });
    expect(parseLatestScalarMetrics({ metrics: null })).toEqual({});
    expect(parseLatestScalarMetrics({ metrics: [{ name: 'x', variants: [] }] })).toEqual({});
  });

  it('uses latest scalar values when present and does not fetch logs', async () => {
    const calls: string[] = [];
    const client = stubClient((endpoint) => {
      calls.push(endpoint);
      return { metrics: [{ name: 'eval_loss', variants: [{ name: 'validation', last_value: 4.5 }] }] };
    });
    const result = await readValidatedTaskMetrics(expected, client);
    expect(result).toEqual({
      status: 'ok',
      source: 'scalar',
      metrics: { eval_loss: 4.5 },
      provenance: null,
    });
    expect(calls).toEqual(['events.get_task_latest_scalar_values']);
  });
});

describe('ClearML sandbox-smoke-v1 log fallback', () => {
  it('falls back from scalar 404 to events.get_task_log and accepts split log chunks', async () => {
    const line = JSON.stringify(payload());
    const split = Math.floor(line.length / 2);
    const calls: Array<{ endpoint: string; body: unknown }> = [];
    const client = stubClient((endpoint, body) => {
      calls.push({ endpoint, body });
      if (endpoint === 'events.get_task_latest_scalar_values') {
        throw new ClearMLError('ClearML events.get_task_latest_scalar_values failed with status 404', 404, endpoint);
      }
      if (endpoint === 'events.get_task_log') {
        return {
          events: [
            logEvent('Process completed successfully\n', { timestamp: 3 }),
            logEvent(line.slice(split), { timestamp: 2 }),
            logEvent(line.slice(0, split), { timestamp: 1 }),
          ],
          returned: 3,
          scroll_id: null,
        };
      }
      throw new Error(`unexpected ${endpoint}`);
    });

    const result = await readValidatedTaskMetrics(expected, client);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.source).toBe('log');
    expect(result.metrics).toEqual({
      eval_loss: 4.72776460647583,
      final_train_loss: 3.6268386840820312,
      samples_per_second: 30512.18,
      samples_processed: 5120,
      steps: 20,
      params: 872,
      duration_seconds: 0.1736,
      peak_vram_bytes: 68287488,
      seed: 1337,
    });
    expect(result.provenance).toMatchObject({
      contract: 'sandbox-smoke-v1',
      commitSha: 'unknown',
      imageDigest: 'unknown',
      commitShaVerified: false,
      imageDigestVerified: false,
    });
    expect(calls[1]).toEqual({
      endpoint: 'events.get_task_log',
      body: { task: TASK_ID, order: 'desc', from: 'tail', batch_size: 500 },
    });
  });

  it('ignores surrounding log text/unrelated JSON and rejects wrong contract', () => {
    const events = [
      logEvent('Starting Task Execution:\n'),
      logEvent(`${JSON.stringify({ contract: 'other-v1', eval_loss: 1, final_train_loss: 1 })}\n`),
      logEvent('Some JSON {"not":"a metrics payload"}\n'),
    ];
    const wrong = parseStructuredMetricsFromLogEvents(events, expected, 'desc');
    expect(wrong).toMatchObject({ kind: 'missing', reason: 'contract_rejected' });

    const unrelated = parseStructuredMetricsFromLogEvents(
      [logEvent('noise\n'), logEvent('{"foo":1}\n')],
      expected,
      'desc'
    );
    expect(unrelated).toMatchObject({ kind: 'missing', reason: 'no_structured_metrics' });
  });

  it('rejects missing/mismatched provenance and unknown external identity', () => {
    const parsePayload = (patch: Record<string, unknown>) => {
      const line = JSON.stringify(payload(patch));
      return parseStructuredMetricsFromLogEvents([logEvent(line)], expected, 'desc');
    };
    expect(parsePayload({ provenance: undefined })).toMatchObject({
      kind: 'missing',
      reason: 'provenance_rejected',
    });
    expect(
      parsePayload({
        provenance: { image_digest: 'unknown', source_sha256_self: 'bad', variant_sha256: '404a7ad0a6b9a4c174e7173781a36f3efb050419ca96888ce3644094363dd54c' },
      })
    ).toMatchObject({ kind: 'missing', reason: 'provenance_rejected' });
    expect(parsePayload({ commit_sha: 'a'.repeat(40) })).toMatchObject({
      kind: 'missing',
      reason: 'provenance_rejected',
    });
    expect(
      parsePayload({ provenance: { ...payload().provenance, image_digest: `sha256:${'b'.repeat(64)}` } })
    ).toMatchObject({ kind: 'missing', reason: 'provenance_rejected' });

    const noTags = { ...expected, taskTags: expected.taskTags.filter((t) => !t.startsWith('ventero_sha:')) };
    expect(
      parseStructuredMetricsFromLogEvents([logEvent(JSON.stringify(payload()))], noTags, 'desc')
    ).toMatchObject({ kind: 'missing', reason: 'provenance_rejected' });
  });

  it('accepts concrete matching provenance and rejects non-finite/out-of-bound metrics', () => {
    const matching = parseStructuredMetricsFromLogEvents(
      [logEvent(JSON.stringify(payload({
        commit_sha: HEAD_SHA,
        provenance: { ...payload().provenance, image_digest: DIGEST },
      })))],
      expected,
      'desc'
    );
    expect(matching).toMatchObject({
      kind: 'ok',
      provenance: { commitShaVerified: true, imageDigestVerified: true },
    });

    const badTypes = [
      { eval_loss: '1.2' },
      { eval_loss: null },
      { steps: 20.5 },
      { peak_vram_bytes: -1 },
      { duration_seconds: 0 },
      { seed: 1e20 },
    ];
    for (const patch of badTypes) {
      const parsed = parseStructuredMetricsFromLogEvents(
        [logEvent(JSON.stringify(payload(patch)))],
        expected,
        'desc'
      );
      expect(parsed).toMatchObject({ kind: 'missing', reason: 'metrics_invalid' });
    }
  });

  it('distinguishes missing evidence from transport failures', async () => {
    const missingClient = stubClient((endpoint) => {
      if (endpoint === 'events.get_task_latest_scalar_values') return { metrics: null };
      return { events: [] };
    });
    expect(await readValidatedTaskMetrics(expected, missingClient)).toMatchObject({
      status: 'missing',
      reason: 'no_structured_metrics',
    });

    const errorClient = stubClient((endpoint) => {
      if (endpoint === 'events.get_task_latest_scalar_values') {
        throw new ClearMLError('ClearML events.get_task_latest_scalar_values failed with status 502', 502, endpoint);
      }
      return { events: [] };
    });
    expect(await readValidatedTaskMetrics(expected, errorClient)).toMatchObject({
      status: 'transport_error',
      endpoint: 'events.get_task_latest_scalar_values',
      httpStatus: 502,
    });

    const logErrorClient = stubClient((endpoint) => {
      if (endpoint === 'events.get_task_latest_scalar_values') {
        throw new ClearMLError('404', 404, endpoint);
      }
      throw new ClearMLError('ClearML events.get_task_log returned invalid JSON', 200, endpoint);
    });
    expect(await readValidatedTaskMetrics(expected, logErrorClient)).toMatchObject({
      status: 'transport_error',
      endpoint: 'events.get_task_log',
      httpStatus: 200,
    });
  });

  it('rejects log events belonging to another task', () => {
    const line = JSON.stringify(payload());
    const events = [logEvent(line, { task: 'other-task' })];
    expect(parseStructuredMetricsFromLogEvents(events, expected, 'desc')).toMatchObject({
      kind: 'missing',
      reason: 'no_structured_metrics',
    });
  });
});
