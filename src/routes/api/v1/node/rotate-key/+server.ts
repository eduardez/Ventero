/**
 * File: src/routes/api/v1/node/rotate-key/+server.ts
 * Purpose: RFC 9421 key rotation — request is signed with the old key; body
 *          carries `new_public_key_pem`. New key active immediately, old key
 *          superseded with a 7-day overlap.
 * Backlinks: src/lib/server/nodes/{auth,service}.ts, contracts/rfc9421/PROFILE.md
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireNodeSignature } from '$lib/server/nodes/auth';
import { parsePublicKeyPem, rotateNodeKey } from '$lib/server/nodes/service';
import { db } from '$lib/server/db';
import { nodeCredentials } from '$lib/db/schema';
import { eq } from 'drizzle-orm';

const MAX_BODY_BYTES = 8 * 1024;

export const POST: RequestHandler = async (event) => {
  const { node, body: raw } = await requireNodeSignature(event, { maxBodyBytes: MAX_BODY_BYTES });
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw || '{}') as Record<string, unknown>;
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const next = parsePublicKeyPem(body.new_public_key_pem);
  const [cred] = await db
    .select({ id: nodeCredentials.id })
    .from(nodeCredentials)
    .where(eq(nodeCredentials.key_fingerprint, node.keyFingerprint))
    .limit(1);
  if (!cred) throw error(403, 'node key not found');
  const rotated = await rotateNodeKey(node.workerId, cred.id, next.pem, next.fingerprint);
  return json(rotated, { status: 201 });
};
