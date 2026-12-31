/**
 * File: src/routes/api/v1/jobs/[id]/logs/+server.ts
 * Purpose: Live job logs as Server-Sent Events — replays job_events, then polls
 *          for new events and closes on terminal state or client abort.
 * Backlinks: src/lib/server/jobs/service.ts, src/lib/db/schema.ts
 * Last: 2025-12-30
 */

import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { asc, eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { jobEvents, jobs } from '$lib/db/schema';
import { getJobOr404, requireJobRead } from '$lib/server/jobs/service';

const TERMINAL = new Set([
  'CANCELLED',
  'COMPLETED',
  'FAILED',
  'TIMED_OUT',
  'INTERRUPTED',
  'REJECTED',
]);
const POLL_MS = 1000;
const MAX_DURATION_MS = 10 * 60 * 1000;

/** GET /api/v1/jobs/[id]/logs — text/event-stream of log lines. */
export const GET: RequestHandler = async (event) => {
  const job = await getJobOr404(event.params.id);
  requireJobRead(event, job.owner_discord_user_id);
  if (!event.request.headers.get('accept')?.includes('text/event-stream') && event.url.searchParams.get('stream') !== '1') {
    // Plain JSON snapshot for non-streaming clients.
    const rows = await db
      .select()
      .from(jobEvents)
      .where(eq(jobEvents.job_id, job.id))
      .orderBy(asc(jobEvents.occurred_at));
    return new Response(
      JSON.stringify({
        lines: rows.map((r) => `${r.occurred_at.toISOString()} [${r.event_type}] ${JSON.stringify(r.detail)}`),
        finished: TERMINAL.has(job.state),
      }),
      { headers: { 'content-type': 'application/json' } }
    );
  }

  const encoder = new TextEncoder();
  const jobId = job.id;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      let closedStream = false;
      let lastAt: Date | null = null;
      const abort = () => {
        closed = true;
      };
      event.request.signal.addEventListener('abort', abort, { once: true });
      const started = Date.now();

      const send = (chunk: string) => {
        if (!closed) controller.enqueue(encoder.encode(chunk));
      };

      try {
        while (!closed && Date.now() - started < MAX_DURATION_MS) {
          const rows = await db
            .select()
            .from(jobEvents)
            .where(eq(jobEvents.job_id, jobId))
            .orderBy(asc(jobEvents.occurred_at));
          for (const r of rows) {
            if (!lastAt || r.occurred_at > lastAt) {
              const line = `${r.occurred_at.toISOString()} [${r.event_type}] ${JSON.stringify(r.detail)}`;
              send(`id: ${r.id}\nevent: log\ndata: ${JSON.stringify({ line })}\n\n`);
              lastAt = r.occurred_at;
            }
          }
          const [current] = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
          if (!current) {
            send(`event: error\ndata: ${JSON.stringify({ message: 'job deleted' })}\n\n`);
            break;
          }
          if (TERMINAL.has(current.state)) {
            send(`event: done\ndata: ${JSON.stringify({ state: current.state })}\n\n`);
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        }
        if (!closed) send(`event: done\ndata: {}\n\n`);
      } catch (e) {
        if (!closed) {
          send(`event: error\ndata: ${JSON.stringify({ message: e instanceof Error ? e.message : String(e) })}\n\n`);
        }
      } finally {
        event.request.signal.removeEventListener('abort', abort);
        if (!closedStream) {
          closedStream = true;
          try {
            controller.close();
          } catch {
            /* already cancelled by client */
          }
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
  });
};
