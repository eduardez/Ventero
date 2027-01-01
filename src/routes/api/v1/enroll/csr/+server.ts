/**
 * File: src/routes/api/v1/enroll/csr/+server.ts
 * Purpose: Node submits its CSR for an approved enrollment code; consumes the
 *          single-use code transactionally and returns the signed certificate
 *          (30 days), the CA chain and the SHA-256 fingerprint.
 * Backlinks: src/lib/server/nodes/{service,ca}.ts
 * Last: 2025-12-31
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { ENROLL_RATE_LIMIT, checkRateLimit, issueEnrollmentCert } from '$lib/server/nodes/service';

export const POST: RequestHandler = async (event) => {
  const ip =
    event.request.headers.get('cf-connecting-ip') ??
    event.request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
    event.getClientAddress();
  if (!checkRateLimit(`enroll-csr:${ip}`, ENROLL_RATE_LIMIT)) {
    throw error(429, 'too many enrollment requests');
  }
  const raw = await event.request.text();
  if (raw.length > 24 * 1024) throw error(413, 'body too large');
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw || '{}') as Record<string, unknown>;
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const code = typeof body.enroll_code === 'string' ? body.enroll_code : '';
  if (!/^[A-Z0-9]{6,16}$/.test(code)) throw error(422, 'enroll_code required');
  const csr = typeof body.csr_pem === 'string' ? body.csr_pem : '';
  const issued = await issueEnrollmentCert(code, csr);
  return json(issued, { status: 201 });
};
