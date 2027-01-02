/**
 * File: tests/logs-fetcher.test.ts
 * Purpose: Cursor-based ClearML console log fetch proof: first read from head,
 *          incremental resume via scroll_id, expired scroll_id replay filtered
 *          by last timestamp (no duplicates), page walk, line/byte bounds, and
 *          interval gate for log-driven thread updates. Fake transport only.
 * Backlinks: src/lib/server/logs/fetcher.ts, src/lib/server/logs/sync.ts
 */

import { describe, expect, it } from 'vitest';
import type { ClearMLClient } from '$lib/server/clearml/client';
import { fetchTaskLogs, type LogCursor } from '$lib/server/logs/fetcher';
import { allowedByInterval, statusIntervalMs, DEFAULT_STATUS_INTERVAL_MS } from '$lib/server/logs/sync';

interface Page {
  events: Array<Record<string, unknown>>;
  scroll_id?: string | null;
}

function fakeClient(pages: (body: Record<string, unknown>) => Page) {
  const calls: Array<Record<string, unknown>> = [];
  const client = {
    async request(endpoint: string, body: unknown, schema: { parse: (v: unknown) => unknown }) {
      expect(endpoint).toBe('events.get_task_log');
      const b = body as Record<string, unknown>;
      calls.push(b);
      return schema.parse(pages(b));
    },
  } as unknown as ClearMLClient;
  return { client, calls };
}

function logEvent(msg: string, timestamp: string) {
  return { type: 'log', task: 'task-1', msg, timestamp };
}

const TASK = 'task-1';

describe('fetchTaskLogs', () => {
  it('first read walks from head and returns chronological log lines', async () => {
    const { client, calls } = fakeClient((body) => {
      if (!body.scroll_id) {
        return { events: [logEvent('boot\n', '2027-01-01T00:00:01Z'), { type: 'info', msg: 'ignored' }], scroll_id: 's1' };
      }
      if (body.scroll_id === 's1') {
        return { events: [logEvent('train step 1\n', '2027-01-01T00:00:02Z')], scroll_id: 's2' };
      }
      return { events: [], scroll_id: null };
    });
    const result = await fetchTaskLogs(TASK, undefined, { client });
    expect(calls[0]).toMatchObject({ task: TASK, order: 'asc', from: 'head' });
    expect(result.events.map((e) => e.message)).toEqual(['boot\n', 'train step 1\n']);
    expect(result.cursor).toEqual({ scroll_id: 's2', last_timestamp: '2027-01-01T00:00:02Z' });
    expect(result.pages).toBe(3);
  });

  it('resumes incrementally via scroll_id and never repeats delivered lines', async () => {
    const { client, calls } = fakeClient((body) => {
      if (body.scroll_id === 's2') {
        return {
          events: [logEvent('step 2\n', '2027-01-01T00:00:03Z'), logEvent('step 3\n', '2027-01-01T00:00:04Z')],
          scroll_id: 's3',
        };
      }
      return { events: [], scroll_id: null };
    });
    const cursor: LogCursor = { scroll_id: 's2', last_timestamp: '2027-01-01T00:00:02Z' };
    const result = await fetchTaskLogs(TASK, cursor, { client });
    expect(calls[0]).toMatchObject({ scroll_id: 's2', from: 'tail' });
    expect(result.events.map((e) => e.message)).toEqual(['step 2\n', 'step 3\n']);
    expect(result.cursor.scroll_id).toBe('s3');
    expect(result.cursor.last_timestamp).toBe('2027-01-01T00:00:04Z');
  });

  it('replays from head when scroll_id expired and dedups by last timestamp', async () => {
    const { client, calls } = fakeClient((body) => {
      // Expired scroll id: server ignores it and returns the whole log from head.
      expect(body.from).toBe('tail');
      if (body.scroll_id === 's-new') return { events: [], scroll_id: null };
      return {
        events: [
          logEvent('old\n', '2027-01-01T00:00:01Z'),
          logEvent('already\n', '2027-01-01T00:00:02Z'),
          logEvent('new\n', '2027-01-01T00:00:05Z'),
        ],
        scroll_id: 's-new',
      };
    });
    const cursor: LogCursor = { scroll_id: 'expired', last_timestamp: '2027-01-01T00:00:02Z' };
    const result = await fetchTaskLogs(TASK, cursor, { client });
    expect(calls).toHaveLength(2);
    expect(result.events.map((e) => e.message)).toEqual(['new\n']);
    expect(result.cursor.last_timestamp).toBe('2027-01-01T00:00:05Z');
  });

  it('returns empty result without moving the cursor when nothing is new', async () => {
    const { client } = fakeClient(() => ({ events: [], scroll_id: 's2' }));
    const cursor: LogCursor = { scroll_id: 's2', last_timestamp: '2027-01-01T00:00:02Z' };
    const result = await fetchTaskLogs(TASK, cursor, { client });
    expect(result.events).toEqual([]);
    expect(result.cursor).toEqual(cursor);
  });

  it('caps lines per fetch and flags truncation', async () => {
    const events = Array.from({ length: 10 }, (_, i) =>
      logEvent(`line ${i}\n`, `2027-01-01T00:00:${String(i + 1).padStart(2, '0')}Z`),
    );
    const { client } = fakeClient(() => ({ events, scroll_id: 's-next' }));
    const result = await fetchTaskLogs(TASK, undefined, { client, maxLines: 4 });
    expect(result.events).toHaveLength(4);
    expect(result.truncated).toBe(true);
  });
});

describe('log status interval gate', () => {
  it('allows the first update and then enforces the interval', () => {
    const t0 = new Date('2027-01-02T00:00:00Z');
    expect(allowedByInterval(null, t0, 30_000)).toBe(true);
    expect(allowedByInterval(t0, new Date(t0.getTime() + 10_000), 30_000)).toBe(false);
    expect(allowedByInterval(t0, new Date(t0.getTime() + 30_000), 30_000)).toBe(true);
  });

  it('defaults to 30s and rejects invalid env values', () => {
    expect(statusIntervalMs({})).toBe(DEFAULT_STATUS_INTERVAL_MS);
    expect(statusIntervalMs({ VENTERO_LOG_STATUS_INTERVAL_MS: '500' })).toBe(30_000);
    expect(statusIntervalMs({ VENTERO_LOG_STATUS_INTERVAL_MS: '45000' })).toBe(45_000);
  });
});
