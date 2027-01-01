/**
 * File: src/routes/api/v1/node/renew/+server.ts
 * Purpose: mTLS node certificate renewal — same key, 30-day certificate, old
 *          certificate kept valid for a 7-day overlap.
 * Backlinks: src/lib/server/nodes/{auth,service}.ts
 * Last: 2025-12-31
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireNodeCert } from '$lib/server/nodes/auth';
import { renewNodeCert } from '$lib/server/nodes/service';
import { db } from '$lib/server/db';
import { nodeCredentials } from '$lib/db/schema';
import { eq } from 'drizzle-orm';

export const POST: RequestHandler = async (event) => {
  const node = await requireNodeCert(event);
  const raw = await event.request.text();
  if (raw.length > 24 * 1024) throw error(413, 'body too large');
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw || '{}') as Record<string, unknown>;
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const csr = typeof body.csr_pem === 'string' ? body.csr_pem : '';
  const [cred] = await db
    .select({ id: nodeCredentials.id })
    .from(nodeCredentials)
    .where(eq(nodeCredentials.cert_fingerprint, node.certFingerprint))
    .limit(1);
  if (!cred) throw error(403, 'certificate not found');
  const renewed = await renewNodeCert(node.workerId, cred.id, csr);
  return json(renewed);
};
