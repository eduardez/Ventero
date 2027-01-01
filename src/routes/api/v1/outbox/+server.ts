/**
 * File: src/routes/api/v1/outbox/+server.ts
 * Purpose: Admin-readable ClearML sync state: pending/processed outbox counts
 *          and the clearml_sync task rows. GET only; the scheduler drains rows.
 * Backlinks: src/lib/server/outbox/exporter.ts
 * Last: 2025-12-31
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireCap } from '$lib/server/jobs/service';
import { syncState } from '$lib/server/outbox/exporter';

export const GET: RequestHandler = async (event) => {
  requireCap(event, 'jobs:read:any');
  return json(await syncState());
};
