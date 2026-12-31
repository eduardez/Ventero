/**
 * File: src/routes/api/v1/jobs/[id]/logs/stream/+server.ts
 * Purpose: EventSource endpoint alias — the canonical SSE implementation lives
 *          at /api/v1/jobs/[id]/logs; EventSource follows this 307 preserving
 *          the Accept: text/event-stream header.
 * Backlinks: src/routes/api/v1/jobs/[id]/logs/+server.ts
 * Last: 2025-12-30
 */

import { redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
  throw redirect(307, `/api/v1/jobs/${encodeURIComponent(event.params.id)}/logs?stream=1`);
};
