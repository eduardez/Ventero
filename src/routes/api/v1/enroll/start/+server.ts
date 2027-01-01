/**
 * File: src/routes/api/v1/enroll/start/+server.ts
 * Purpose: Node enrollment bootstrap (unauthenticated, rate limited by IP) —
 *          registers a single-use enrollment code for a node key fingerprint.
 * Backlinks: src/lib/server/nodes/service.ts
 * Last: 2025-12-31
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
  ENROLL_RATE_LIMIT,
  checkRateLimit,
  parseEnrollStart,
  startEnrollment,
} from '$lib/server/nodes/service';

export const POST: RequestHandler = async (event) => {
  const ip =
    event.request.headers.get('cf-connecting-ip') ??
    event.request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
    event.getClientAddress();
  if (!checkRateLimit(`enroll:${ip}`, ENROLL_RATE_LIMIT)) {
    throw error(429, 'too many enrollment attempts');
  }
  const raw = await event.request.text();
  if (raw.length > 8 * 1024) throw error(413, 'body too large');
  let body: unknown;
  try {
    body = JSON.parse(raw || '{}');
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const input = parseEnrollStart(body);
  const result = await startEnrollment(input, event.url.origin);
  return json(result);
};
