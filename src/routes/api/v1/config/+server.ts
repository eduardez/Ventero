/**
 * File: src/routes/api/v1/config/+server.ts
 * Purpose: Operational configuration revisions — latest revision per key,
 *          ordered by key, with full revision history on request.
 * Backlinks: src/lib/db/schema.ts (config_revisions)
 * Last: 2025-12-30
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { desc } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { configRevisions } from '$lib/db/schema';
import { requireCap } from '$lib/server/jobs/service';

export const GET: RequestHandler = async (event) => {
  requireCap(event, 'config:read');
  const includeHistory = event.url.searchParams.get('history') === '1';

  const rows = await db
    .select()
    .from(configRevisions)
    .orderBy(desc(configRevisions.applied_at))
    .limit(500);

  const mapped = rows.map((r) => ({
    id: `${r.config_key}@${r.version}`,
    key: r.config_key,
    config_key: r.config_key,
    value: r.value,
    version: r.version,
    applied_by: r.applied_by,
    applied_at: r.applied_at.toISOString(),
  }));

  if (includeHistory) return json({ revisions: mapped, history: mapped });

  const latestByKey = new Map<string, (typeof mapped)[number]>();
  for (const row of mapped) {
    if (!latestByKey.has(row.config_key)) latestByKey.set(row.config_key, row);
  }
  const latest = [...latestByKey.values()].sort((a, b) => a.config_key.localeCompare(b.config_key));
  return json({ revisions: latest, history: mapped, keys: latest.length });
};

