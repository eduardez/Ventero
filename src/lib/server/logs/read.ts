/**
 * File: src/lib/server/logs/read.ts
 * Purpose: Read the last N console log lines for `/ventero logs run:<id>`.
 *          Live ClearML tail when a task exists (`events.get_task_log` with
 *          order=desc/from=tail), falling back to the stored bounded `run.log`
 *          excerpt when ClearML is unavailable or the run is simulated.
 * Backlinks: src/lib/server/discord/interactions.ts, src/lib/server/logs/fetcher.ts
 */

import { asc, eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { runEvents } from '$lib/db/schema';
import type { RunRowLike } from '$lib/server/runs/types';
import { ClearMLClient } from '$lib/server/clearml/client';
import { taskLogPageSchema, type LogEvent } from './fetcher';

export const LOG_TAIL_DEFAULT = 25;
export const LOG_TAIL_MAX = 100;

export function clampLogLines(raw: string | number | undefined): number {
  const n = Number(raw ?? LOG_TAIL_DEFAULT);
  if (!Number.isFinite(n) || n <= 0) return LOG_TAIL_DEFAULT;
  return Math.min(LOG_TAIL_MAX, Math.trunc(n));
}

/** Last N raw log lines from ClearML (oldest-first after reversing the tail). */
export async function fetchTaskLogTail(
  taskId: string,
  lines: number,
  opts: { fetchImpl?: typeof fetch; client?: ClearMLClient } = {},
): Promise<LogEvent[]> {
  const client = opts.client ?? new ClearMLClient({ fetchImpl: opts.fetchImpl });
  const response = await client.request(
    'events.get_task_log',
    { task: taskId, order: 'desc', from: 'tail', batch_size: Math.min(500, Math.max(lines, 50)) },
    taskLogPageSchema,
  );
  const rawEvents = Array.isArray(response.events) ? response.events : [];
  const out: LogEvent[] = [];
  for (const raw of rawEvents) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const event = raw as Record<string, unknown>;
    if (event.type !== 'log') continue;
    if (typeof event.task === 'string' && event.task !== taskId) continue;
    if (typeof event.msg !== 'string') continue;
    const ts = event.timestamp;
    out.push({
      timestamp: typeof ts === 'string' ? ts : typeof ts === 'number' ? new Date(ts).toISOString() : '',
      message: event.msg,
    });
  }
  return out.reverse().slice(-lines);
}

/** Stored excerpt lines from the latest `run.log` event. */
export async function storedLogLines(runId: string, lines: number): Promise<string[]> {
  const rows = await db
    .select()
    .from(runEvents)
    .where(eq(runEvents.run_id, runId))
    .orderBy(asc(runEvents.seq))
    .limit(200);
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i].kind !== 'run.log') continue;
    const detail = (rows[i].detail ?? {}) as Record<string, unknown>;
    const stored = Array.isArray(detail.lines)
      ? detail.lines.filter((l): l is string => typeof l === 'string')
      : [];
    return stored.slice(-lines);
  }
  return [];
}

export interface RunLogReadResult {
  source: 'clearml' | 'stored';
  lines: string[];
}

export async function readRunLogs(
  run: Pick<RunRowLike, 'id' | 'execution_mode' | 'task_id'>,
  lines: number,
  opts: { fetchImpl?: typeof fetch; client?: ClearMLClient } = {},
): Promise<RunLogReadResult> {
  if (run.execution_mode === 'clearml' && run.task_id) {
    try {
      const tail = await fetchTaskLogTail(run.task_id, lines, opts);
      const flat = tail.flatMap((e) => e.message.replace(/\r\n?/g, '\n').split('\n')).filter((l) => l.trim());
      if (flat.length) return { source: 'clearml', lines: flat.slice(-lines) };
    } catch {
      // Fall through to the stored excerpt; a ClearML outage must not block status/log read.
    }
  }
  return { source: 'stored', lines: (await storedLogLines(run.id, lines)).slice(-lines) };
}
