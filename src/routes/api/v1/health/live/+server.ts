/**
 * File: src/routes/api/v1/health/live/+server.ts
 * Purpose: Liveness probe — process is up and serving requests. No DB contact.
 * Backlinks: Dockerfile HEALTHCHECK, Helm probes
 * Last: 2025-12-30
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async () => {
  return json({
    status: 'ok',
    service: 'cervantes-compute',
    time: new Date().toISOString(),
  });
};
