/**
 * File: src/routes/api/v1/audit/+server.ts
 * Purpose: Audit log query — filterable by user/job/worker/type/severity/
 *          correlation/search with bounded limit. Severity, correlation_id and
 *          worker_id are read from detail JSON when present.
 * Backlinks: src/lib/db/schema.ts (audit_events), src/lib/server/audit/record.ts
 * Last: 2025-12-30
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { and, desc, eq, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '$lib/server/db';
import { auditEvents } from '$lib/db/schema';
import { requireCap } from '$lib/server/jobs/service';

const querySchema = z.object({
  q: z.string().max(200).optional(),
  user_id: z.string().max(128).optional(),
  job_id: z.string().max(128).optional(),
  worker_id: z.string().max(128).optional(),
  event_type: z.string().max(128).optional(),
  severity: z.enum(['INFO', 'WARNING', 'ERROR', 'CRITICAL']).optional(),
  correlation_id: z.string().max(128).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

export const GET: RequestHandler = async (event) => {
  requireCap(event, 'audit:read');

  const params = event.url.searchParams;
  const parsed = querySchema.safeParse({
    q: params.get('q') ?? undefined,
    user_id: params.get('user_id') ?? undefined,
    job_id: params.get('job_id') ?? undefined,
    worker_id: params.get('worker_id') ?? undefined,
    event_type: params.get('event_type') ?? undefined,
    severity: params.get('severity') ?? undefined,
    correlation_id: params.get('correlation_id') ?? undefined,
    limit: params.get('limit') ?? undefined,
  });
  if (!parsed.success) {
    throw error(422, `invalid query: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
  }
  const f = parsed.data;

  const filters: SQL[] = [];
  if (f.user_id) filters.push(eq(auditEvents.user_id, f.user_id));
  if (f.job_id) filters.push(eq(auditEvents.job_id, f.job_id));
  if (f.event_type) filters.push(eq(auditEvents.event_type, f.event_type));

  const rows = await db
    .select()
    .from(auditEvents)
    .where(filters.length ? and(...filters) : undefined)
    .orderBy(desc(auditEvents.occurred_at))
    .limit(f.limit * 4);

  const needle = f.q?.toLowerCase().trim();

  const events = rows
    .map((r) => {
      const detail = (r.detail ?? {}) as Record<string, unknown>;
      const severity =
        typeof detail.severity === 'string' ? detail.severity.toUpperCase() : 'INFO';
      const workerId = typeof detail.worker_id === 'string' ? detail.worker_id : null;
      const correlationId =
        typeof detail.correlation_id === 'string' ? detail.correlation_id : null;
      return {
        id: r.id,
        event_type: r.event_type,
        severity,
        user_id: r.user_id,
        actor: r.user_id,
        job_id: r.job_id,
        job_attempt_id: r.job_attempt_id,
        worker_id: workerId,
        correlation_id: correlationId,
        detail,
        occurred_at: r.occurred_at.toISOString(),
      };
    })
    .filter((e) => {
      if (f.worker_id && e.worker_id !== f.worker_id) return false;
      if (f.severity && e.severity !== f.severity) return false;
      if (f.correlation_id && e.correlation_id !== f.correlation_id) return false;
      if (needle) {
        const hay = `${e.event_type} ${JSON.stringify(e.detail)}`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    })
    .slice(0, f.limit);

  return json({ events, audit_events: events, count: events.length });
};
