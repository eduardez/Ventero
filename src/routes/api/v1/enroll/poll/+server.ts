/**
 * File: src/routes/api/v1/enroll/poll/+server.ts
 * Purpose: Node polls an enrollment code — 202 while pending, 200 once an
 *          admin approved the node (returns the node id), 409/410 on
 *          consumed/expired.
 * Backlinks: src/lib/server/nodes/service.ts
 * Last: 2025-12-31
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { ENROLL_POLL_RATE_LIMIT, checkRateLimit, pollEnrollment } from '$lib/server/nodes/service';

export const POST: RequestHandler = async (event) => {
  const ip =
    event.request.headers.get('cf-connecting-ip') ??
    event.request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
    event.getClientAddress();
  if (!checkRateLimit(`enroll-poll:${ip}`, ENROLL_POLL_RATE_LIMIT)) {
    throw error(429, 'too many enrollment polls');
  }
  let body: unknown;
  try {
    body = await event.request.json();
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const code = typeof (body as Record<string, unknown>)?.enroll_code === 'string'
    ? ((body as Record<string, unknown>).enroll_code as string)
    : '';
  if (!/^[A-Z0-9]{6,16}$/.test(code)) throw error(422, 'enroll_code required');

  const result = await pollEnrollment(code);
  switch (result.status) {
    case 'pending':
      return json(result, { status: 202 });
    case 'consumed':
      throw error(409, 'enrollment already consumed');
    case 'expired':
      throw error(410, 'enrollment expired');
    default:
      return json(result, { status: 200 });
  }
};
