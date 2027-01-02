/**
 * File: src/lib/server/logs/fetcher.ts
 * Purpose: Cursor-based ClearML console log fetch (`events.get_task_log`).
 *          Persists only the cursor (last scroll_id + last event timestamp) and
 *          the dedup set so restarts never re-deliver lines; full logs stay in
 *          ClearML. `from_date` does not exist on this endpoint: incremental
 *          reads resume from the stored scroll_id, and on an expired scroll_id
 *          replay from `head` filtering by timestamp.
 * Backlinks: src/lib/server/runs/service.ts, src/lib/server/runs/delivery.ts,
 *            src/lib/server/clearml/client.ts, tests/logs-fetcher.test.ts
 */

import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { runLogCursors } from '$lib/db/schema';
import { ClearMLClient, getClearMLClient, unwrap } from '$lib/server/clearml/client';

export const taskLogPageSchema = unwrap(
  z
    .object({
      events: z.array(z.unknown()).nullable().optional(),
      scroll_id: z.string().nullable().optional(),
    })
    .loose(),
);

export interface LogEvent {
  timestamp: string;
  message: string;
}

export interface LogCursor {
  scroll_id: string | null;
  last_timestamp: string | null;
}

export interface FetchTaskLogsResult {
  events: LogEvent[];
  cursor: LogCursor;
  pages: number;
  truncated: boolean;
}

export const LOG_PAGE_SIZE = 500;
export const MAX_LOG_PAGES = 4;
export const MAX_LOG_LINES_PER_FETCH = 1000;

const NO_CURSOR: LogCursor = { scroll_id: null, last_timestamp: null };

function eventTimestamp(raw: Record<string, unknown>, fallback: number): string {
  const ts = raw.timestamp;
  if (typeof ts === 'string' && ts) return ts;
  if (typeof ts === 'number' && Number.isFinite(ts)) return new Date(ts).toISOString();
  return new Date(fallback).toISOString();
}

/**
 * Fetch new console log lines for one ClearML task. First call walks the full
 * log from `head`; later calls resume from `cursor.scroll_id` and backward-scan
 * on an expired scroll_id, filtering by `cursor.last_timestamp` and the
 * per-line dedup counter.
 */
export async function fetchTaskLogs(
  taskId: string,
  cursor: LogCursor = NO_CURSOR,
  opts: {
    client?: ClearMLClient;
    fetchImpl?: typeof fetch;
    pageSize?: number;
    maxPages?: number;
    maxLines?: number;
  } = {},
): Promise<FetchTaskLogsResult> {
  const client = opts.client ?? new ClearMLClient({ fetchImpl: opts.fetchImpl });
  const pageSize = Math.min(500, Math.max(1, opts.pageSize ?? LOG_PAGE_SIZE));
  const maxPages = Math.max(1, opts.maxPages ?? MAX_LOG_PAGES);
  const maxLines = Math.max(1, opts.maxLines ?? MAX_LOG_LINES_PER_FETCH);
  const resume = Boolean(cursor.scroll_id || cursor.last_timestamp);
  const events: LogEvent[] = [];
  let scrollId: string | null = resume ? cursor.scroll_id : null;
  let pages = 0;
  let truncated = false;
  let lastTimestamp = cursor.last_timestamp;

  for (let page = 0; page < maxPages; page += 1) {
    const body: Record<string, unknown> = {
      task: taskId,
      order: 'asc',
      from: resume ? 'tail' : 'head',
      batch_size: pageSize,
    };
    if (scrollId) body.scroll_id = scrollId;
    const response = await client.request('events.get_task_log', body, taskLogPageSchema);
    pages += 1;
    const rawEvents = Array.isArray(response.events) ? response.events : [];
    const nextScroll = typeof response.scroll_id === 'string' && response.scroll_id ? response.scroll_id : null;
    let progressed = false;

    for (const raw of rawEvents) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const event = raw as Record<string, unknown>;
      if (event.type !== 'log') continue;
      if (typeof event.task === 'string' && event.task !== taskId) continue;
      if (typeof event.msg !== 'string') continue;
      const timestamp = eventTimestamp(event, Date.now());
      if (resume && cursor.last_timestamp && timestamp <= cursor.last_timestamp) continue;
      if (events.length >= maxLines) {
        truncated = true;
        break;
      }
      events.push({ timestamp, message: event.msg });
      lastTimestamp = timestamp;
      progressed = true;
    }

    scrollId = nextScroll ?? scrollId;
    if (!nextScroll || !rawEvents.length || truncated) break;
    // An expired/duplicate scroll_id page that advances nothing would loop forever.
    if (!progressed && page > 0) break;
  }

  if (!events.length && resume && scrollId === cursor.scroll_id) {
    return { events: [], cursor: { ...cursor }, pages, truncated };
  }
  return {
    events,
    cursor: { scroll_id: scrollId, last_timestamp: lastTimestamp },
    pages,
    truncated,
  };
}

export async function loadLogCursor(runId: string): Promise<LogCursor> {
  const [row] = await db.select().from(runLogCursors).where(eq(runLogCursors.run_id, runId)).limit(1);
  if (!row) return { ...NO_CURSOR };
  return { scroll_id: row.last_scroll_id, last_timestamp: row.last_event_timestamp };
}

/** Persist only cursor metadata (never raw log content). */
export async function saveLogCursor(runId: string, cursor: LogCursor, statusAt?: Date | null): Promise<void> {
  const now = new Date();
  await db
    .insert(runLogCursors)
    .values({
      run_id: runId,
      last_scroll_id: cursor.scroll_id,
      last_event_timestamp: cursor.last_timestamp,
      last_status_at: statusAt ?? null,
      updated_at: now,
    })
    .onConflictDoUpdate({
      target: runLogCursors.run_id,
      set: {
        last_scroll_id: cursor.scroll_id,
        last_event_timestamp: cursor.last_timestamp,
        ...(statusAt !== undefined ? { last_status_at: statusAt } : {}),
        updated_at: now,
      },
    });
}

/** Read the interval gate timestamp (null when never updated). */
export async function loadLastStatusAt(runId: string): Promise<Date | null> {
  const [row] = await db
    .select({ at: runLogCursors.last_status_at })
    .from(runLogCursors)
    .where(eq(runLogCursors.run_id, runId))
    .limit(1);
  return row?.at ?? null;
}

export async function touchStatusAt(runId: string, at: Date): Promise<void> {
  await db
    .insert(runLogCursors)
    .values({ run_id: runId, last_status_at: at, updated_at: at })
    .onConflictDoUpdate({ target: runLogCursors.run_id, set: { last_status_at: at, updated_at: at } });
}

export { getClearMLClient };
