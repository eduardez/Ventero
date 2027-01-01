/**
 * File: src/routes/api/v1/node/claim/+server.ts
 * Purpose: mTLS node claim — returns the next OFFERED attempt for the calling
 *          worker or 204 + Retry-After when nothing is claimable. Idempotent
 *          per X-Request-Key (persisted on the attempt) so a retried claim
 *          never double-offers or reuses another job.
 * Backlinks: src/lib/server/attempts/service.ts
 * Last: 2025-12-31
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireNodeCert } from '$lib/server/nodes/auth';
import { claimNextAttempt, noContent } from '$lib/server/attempts/service';

export const POST: RequestHandler = async (event) => {
  const node = await requireNodeCert(event);
  const raw = await event.request.text();
  if (raw.length > 4 * 1024) throw error(413, 'body too large');
  let body: Record<string, unknown> = {};
  if (raw) {
    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw error(400, 'request body must be valid JSON');
    }
  }
  const requestKeyRaw = event.request.headers.get('x-request-key') ?? body.request_key;
  const requestKey =
    typeof requestKeyRaw === 'string' && /^[A-Za-z0-9._:-]{8,128}$/.test(requestKeyRaw) ? requestKeyRaw : undefined;
  const offer = await claimNextAttempt(node.workerId, requestKey);
  if (!offer) return noContent();
  return json(offer);
};
