/**
 * File: tests/clearml-workers.test.ts
 * Purpose: Regression checks for ClearML workers.get_all parsing and worker
 *          discovery safely linking/inserting workers without external calls.
 * Backlinks: src/lib/server/clearml/workers.ts, src/lib/server/workers/inventory.ts
 * Last: 2027-01-01
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import {
  clearmlWorkerSchema,
  getWorkerCapabilities,
  listWorkers as listClearMlWorkers,
  type ClearMLWorker,
} from '$lib/server/clearml/workers';
import type { ClearMLClient } from '$lib/server/clearml/client';
import { normalizeWorker } from '$lib/server/workers/capabilities';
import {
  clearmlReportState,
  mergeClearmlReports,
  syncClearmlWorkers,
  type ClearmlWorkerReport,
} from '$lib/server/workers/inventory';

const sample = {
  company: { id: 'company-id', name: 'clearml' },
  id: 'Israfel:gpu0',
  ip: '10.42.2.1',
  last_activity_time: '2027-01-01T10:19:26.468539+00:00',
  last_report_time: '2027-01-01T10:19:26.468539+00:00',
  queues: [{ id: 'queue-id', name: 'gpu-israfel', num_tasks: 0 }],
  register_time: '2027-01-01T10:10:50.737254+00:00',
  register_timeout: 600,
  system_tags: [],
  tags: [],
  user: { id: 'user-id', name: 'CervantesLabs Admin' },
};

const report = (patch: Partial<ClearmlWorkerReport> = {}): ClearmlWorkerReport => ({
  id: sample.id,
  name: sample.id,
  status: undefined,
  queues: ['gpu-israfel'],
  last_activity_time: sample.last_activity_time,
  last_report_time: sample.last_report_time,
  register_timeout: sample.register_timeout,
  ...patch,
});

const sampleNow = new Date('2027-01-01T10:20:00.000Z');
const sampleWorker = (patch: Record<string, unknown> = {}) =>
  normalizeWorker({
    worker_id: '00000000-0000-4000-8000-000000000001',
    name: 'Israfel:gpu0',
    gpu_type: 'NVIDIA GeForce GTX 1050',
    gpu_memory_gb: 4,
    trust_profile: 'TRUSTED_SMOKE',
    queue: 'gpu-israfel',
    state: 'AVAILABLE',
    clearml_id: null,
    ...patch,
  });

const url = process.env.DATABASE_URL || 'postgresql://ventero:ventero@localhost:5432/ventero';
let client: Client | null = null;
let ready = false;

beforeAll(async () => {
  try {
    client = new Client({ connectionString: url, connectionTimeoutMillis: 1500 });
    await client.connect();
    ready = true;
  } catch {
    ready = false;
  }
});

afterAll(async () => {
  if (client) await client.end().catch(() => {});
});

describe('ClearML worker parsing', () => {
  it('accepts object user, missing name/status, timestamps and queues', async () => {
    const parsed = clearmlWorkerSchema.parse(sample);
    expect(parsed.name).toBe('Israfel:gpu0');
    expect(parsed.status).toBeUndefined();

    const stub = {
      request: async (_endpoint: string, _body: unknown, schema: { parse: (v: unknown) => unknown }) =>
        schema.parse({ meta: {}, data: { workers: [sample] } }),
    } as unknown as ClearMLClient;
    const workers = await listClearMlWorkers({ limit: 10 }, stub);
    expect(workers).toHaveLength(1);
    expect(workers[0].id).toBe('Israfel:gpu0');
    expect(workers[0].name).toBe('Israfel:gpu0');
    expect(getWorkerCapabilities(workers[0] as ClearMLWorker).status).toBe('unknown');
  });
});

describe('ClearML worker discovery', () => {
  it('inserts remote-only workers as visible but unschedulable placeholders', () => {
    const [worker] = mergeClearmlReports([], [report()], sampleNow);
    expect(worker).toMatchObject({
      name: 'Israfel:gpu0',
      clearml_worker_id: 'Israfel:gpu0',
      queue: 'gpu-israfel',
      gpu_type: 'unknown',
      gpu_memory_gb: 0,
      supports_bf16: false,
      state: 'PENDING_APPROVAL',
      trust_profile: 'QUARANTINED',
      is_trusted_smoke: false,
    });
  });

  it('matches only by clearml_id and preserves policy states', () => {
    // A local worker that shares a ClearML worker's *name* is never merged:
    // name is not identity.
    const sameName = sampleWorker({ state: 'AVAILABLE', clearml_id: null });
    const [untouched] = mergeClearmlReports([sameName], [report()], sampleNow);
    expect(untouched.clearml_worker_id).toBeNull();
    expect(untouched.worker_id).toBe(sameName.worker_id);

    const linked = sampleWorker({ state: 'OFFLINE', clearml_id: 'Israfel:gpu0' });
    const [refined] = mergeClearmlReports([linked], [report()], sampleNow);
    expect(refined.state).toBe('AVAILABLE');
    expect(refined.clearml_worker_id).toBe('Israfel:gpu0');

    const paused = sampleWorker({ state: 'PAUSED', trust_profile: 'TRUSTED_SMOKE', clearml_id: 'Israfel:gpu0' });
    const [preserved] = mergeClearmlReports([paused], [report()], sampleNow);
    expect(preserved.state).toBe('PAUSED');
    expect(preserved.trust_profile).toBe('TRUSTED_SMOKE');
    expect(preserved.clearml_worker_id).toBe('Israfel:gpu0');
  });

  it('derives liveness from last report timestamps when status is absent', () => {
    expect(clearmlReportState(report(), sampleNow)).toBe('AVAILABLE');
    const stale = new Date(Date.parse(sample.last_report_time) + 601_000);
    expect(clearmlReportState(report(), stale)).toBe('OFFLINE');
    expect(clearmlReportState(report({ status: 'busy' }), sampleNow)).toBe('BUSY');
  });

  it('persists discovered workers in PostgreSQL idempotently', async () => {
    if (!ready || !client) return;
    const tag = `vitest-clearml-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const name = `${tag}:gpu0`;
    const queue = `gpu-${tag}`;
    const remote = report({
      id: name,
      name,
      queues: [queue],
      last_report_time: new Date().toISOString(),
      last_activity_time: new Date().toISOString(),
    });
    try {
      const first = await syncClearmlWorkers([remote], new Date());
      expect(first.inserted).toBe(1);
      const row = await client.query(
        `select name, state, trust_profile, queue, gpu_type, gpu_memory_gb, clearml_id
         from workers where name=$1`,
        [name]
      );
      expect(row.rows[0]).toMatchObject({
        name,
        state: 'PENDING_APPROVAL',
        trust_profile: 'QUARANTINED',
        queue,
        gpu_type: 'unknown',
        gpu_memory_gb: 0,
        clearml_id: name,
      });

      const second = await syncClearmlWorkers([remote], new Date());
      expect(second.inserted).toBe(0);
      expect(second.changed).toBe(0);
    } finally {
      await client.query('delete from workers where name=$1', [name]);
    }
  });
});
