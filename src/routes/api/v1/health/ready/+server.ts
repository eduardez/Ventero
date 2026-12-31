/**
 * File: src/routes/api/v1/health/ready/+server.ts
 * Purpose: Readiness probe — verifies PostgreSQL connectivity.
 * Backlinks: src/lib/server/db.ts (checkDbHealth)
 * Last: 2025-12-30
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { checkDbHealth } from '$lib/server/db';

export const GET: RequestHandler = async () => {
  const dbOk = await checkDbHealth();
  const body = {
    status: dbOk ? 'ready' : 'not_ready',
    checks: { database: dbOk ? 'ok' : 'unavailable' },
    time: new Date().toISOString(),
  };
  return json(body, { status: dbOk ? 200 : 503 });
};
