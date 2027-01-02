/**
 * File: src/lib/server/logs/sync.ts
 * Purpose: Reconcile one ClearML run's console logs into the run outbox:
 *          incremental cursor fetch, secret redaction, bounded excerpt in the
 *          `run.log` event, and 30 s interval gate for thread status edits.
 *          Full logs stay in ClearML; only cursor + bounded excerpt are stored.
 * Backlinks: src/lib/server/runs/service.ts, src/lib/server/runs/delivery.ts,
 *            src/lib/server/logs/{fetcher,sanitize}.ts
 */

import { db } from '$lib/server/db';
import type { RunRowLike } from '$lib/server/runs/types';
import { appendRunEvent } from '$lib/server/runs/store';
import {
  fetchTaskLogs,
  loadLastStatusAt,
  loadLogCursor,
  saveLogCursor,
  type LogCursor,
} from './fetcher';
import { redactSecrets, boundLines } from './sanitize';

/** Maximum excerpt lines kept per event (rendered with further per-channel caps). */
export const LOG_EXCERPT_MAX_LINES = 25;
/** Byte cap for the stored excerpt. */
export const LOG_EXCERPT_MAX_BYTES = 1800;
/** Default minimum interval between log-driven thread status edits. */
export const DEFAULT_STATUS_INTERVAL_MS = 30_000;

export function statusIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.VENTERO_LOG_STATUS_INTERVAL_MS ?? '');
  return Number.isFinite(raw) && raw >= 1000 ? raw : DEFAULT_STATUS_INTERVAL_MS;
}

/** True when no prior update exists or the interval elapsed. */
export function allowedByInterval(lastAt: Date | null, now: Date, intervalMs: number): boolean {
  if (!lastAt) return true;
  return now.getTime() - lastAt.getTime() >= intervalMs;
}

export interface SyncRunLogsResult {
  fetched: number;
  enqueued: boolean;
  seq?: number;
}

/**
 * Fetch new ClearML log lines for a run and enqueue one `run.log` delivery
 * when there is new output and the status-edit interval has elapsed. Never
 * throws for missing ClearML config; caller wraps in try/catch like metrics.
 */
export async function syncRunLogs(
  run: Pick<RunRowLike, 'id' | 'execution_mode' | 'task_id' | 'thread_id' | 'display_id'>,
  opts: {
    fetchImpl?: typeof fetch;
    now?: Date;
    intervalMs?: number;
    /** Skip cursor lookup/save (pure transport test). */
    cursor?: LogCursor;
  } = {},
): Promise<SyncRunLogsResult> {
  if (run.execution_mode !== 'clearml' || !run.task_id) return { fetched: 0, enqueued: false };
  const now = opts.now ?? new Date();
  const cursor = opts.cursor ?? (await loadLogCursor(run.id));
  const result = await fetchTaskLogs(run.task_id, cursor, { fetchImpl: opts.fetchImpl });
  if (!result.events.length) {
    if (!opts.cursor) await saveLogCursor(run.id, result.cursor);
    return { fetched: 0, enqueued: false };
  }

  const lastAt = opts.cursor ? null : await loadLastStatusAt(run.id);
  if (!allowedByInterval(lastAt, now, opts.intervalMs ?? statusIntervalMs())) {
    // Interval not elapsed: keep the cursor untouched so the next pass still
    // sees these lines instead of dropping them.
    return { fetched: result.events.length, enqueued: false };
  }

  const rawLines = result.events
    .flatMap((e) => e.message.replace(/\r\n?/g, '\n').split('\n'))
    .map((line) => redactSecrets(line).trimEnd())
    .filter((line) => line.length > 0);
  if (!rawLines.length) return { fetched: result.events.length, enqueued: false };
  const bounded = boundLines(rawLines.slice(-LOG_EXCERPT_MAX_LINES), {
    maxLines: LOG_EXCERPT_MAX_LINES,
    maxBytes: LOG_EXCERPT_MAX_BYTES,
  });
  const lines = bounded.lines;
  // Prepend truncation note when more new lines arrived than fit the excerpt.
  const truncated = result.truncated || rawLines.length > LOG_EXCERPT_MAX_LINES;
  let seq: number | undefined;
  await db.transaction(async (tx) => {
    const out = await appendRunEvent(tx, {
      run_id: run.id,
      kind: 'run.log',
      detail: { lines, truncated, state: 'RUNNING' },
      destinations: ['discord.thread', 'github.comment'],
      deliveryKind: 'log',
    });
    seq = out.seq;
  });
  if (!opts.cursor) await saveLogCursor(run.id, result.cursor, now);
  return { fetched: result.events.length, enqueued: true, seq };
}
