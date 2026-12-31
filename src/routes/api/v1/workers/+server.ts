/**
 * File: src/routes/api/v1/workers/+server.ts
 * Purpose: Worker inventory for the GPU Pool dashboard — DB rows normalized to
 *          capability records with active reservation/job context.
 * Backlinks: src/lib/server/workers/inventory.ts, src/lib/server/workers/capabilities.ts
 * Last: 2025-12-30
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { and, eq, gt } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { auditEvents, resourceReservations, workers } from '$lib/db/schema';
import { normalizeWorker, type RawWorker } from '$lib/server/workers/capabilities';
import { requireCap } from '$lib/server/jobs/service';

export const GET: RequestHandler = async (event) => {
  requireCap(event, 'workers:read');

  const [rows, reservations, events] = await Promise.all([
    db.select().from(workers),
    db
      .select()
      .from(resourceReservations)
      .where(and(eq(resourceReservations.active, true), gt(resourceReservations.expires_at, new Date()))),
    db.select().from(auditEvents).limit(500),
  ]);

  const activeByWorker = new Map(reservations.map((r) => [r.worker_id, r.job_id]));
  const eventsByWorker = new Map<string, Array<Record<string, unknown>>>();
  for (const e of events) {
    const detail = (e.detail ?? {}) as Record<string, unknown>;
    const wid = typeof detail.worker_id === 'string' ? detail.worker_id : null;
    if (!wid) continue;
    const list = eventsByWorker.get(wid) ?? [];
    list.push({
      id: e.id,
      event_type: e.event_type,
      detail,
      occurred_at: e.occurred_at.toISOString(),
    });
    eventsByWorker.set(wid, list);
  }

  const inventory = rows.map((row) => {
    const normalized = normalizeWorker(row as unknown as RawWorker);
    const id = String(row.id);
    return {
      id,
      worker_id: id,
      name: row.name,
      gpu_type: row.gpu_type,
      gpu_memory_gb: row.gpu_memory_gb,
      vram_gb: normalized.vram_gb,
      state: normalized.state,
      trust_profile: normalized.trust_profile,
      queue: normalized.queue,
      supports_bf16: normalized.supports_bf16,
      capabilities: normalized.capabilities,
      israfel: normalized.israfel,
      is_trusted_smoke: normalized.is_trusted_smoke,
      clearml_id: row.clearml_id,
      current_job_id: activeByWorker.get(id) ?? null,
      events: (eventsByWorker.get(id) ?? []).slice(-20),
      created_at: row.created_at.toISOString(),
      updated_at: row.updated_at.toISOString(),
    };
  });

  return json({ workers: inventory });
};
