/**
 * File: src/routes/api/v1/enroll/activate/+server.ts
 * Purpose: Node activation with proof-of-possession: request is signed like
 *          any node request (keyid == session key_fingerprint) and body carries
 *          `{ enroll_code, public_key_pem }`. Ventero verifies the signature
 *          against the provided key, checks sha256(SPKI DER) == keyid ==
 *          session.key_fingerprint, consumes the nonce, then transactionally
 *          consumes the code and persists the credential.
 * Backlinks: src/lib/server/nodes/{auth,signature,service}.ts, contracts/rfc9421/PROFILE.md
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { ENROLL_RATE_LIMIT, checkRateLimit } from '$lib/server/nodes/service';
import { activateEnrollment, parsePublicKeyPem } from '$lib/server/nodes/service';
import { consumeNonce, verifySignedRequestWithKey } from '$lib/server/nodes/auth';
import { db } from '$lib/server/db';
import { enrollSessions } from '$lib/db/schema';
import { eq } from 'drizzle-orm';
import { keyFingerprintFromPem } from '$lib/server/nodes/signature';

const MAX_BODY_BYTES = 8 * 1024;

export const POST: RequestHandler = async (event) => {
  const ip =
    event.request.headers.get('cf-connecting-ip') ??
    event.request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
    event.getClientAddress();
  if (!checkRateLimit(`enroll-activate:${ip}`, ENROLL_RATE_LIMIT)) {
    throw error(429, 'too many enrollment requests');
  }

  // Peek at the claimed public key to verify the signature against it without
  // trusting the body: the signature covers the exact bytes we verify.
  const rawPeek = await event.request.clone().text();
  if (Buffer.byteLength(rawPeek, 'utf8') > MAX_BODY_BYTES) throw error(413, 'body too large');
  let peek: Record<string, unknown>;
  try {
    peek = JSON.parse(rawPeek || '{}') as Record<string, unknown>;
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const code = typeof peek.enroll_code === 'string' ? peek.enroll_code : '';
  if (!/^[A-Z0-9]{6,16}$/.test(code)) throw error(422, 'enroll_code required');
  const claimed = parsePublicKeyPem(peek.public_key_pem);
  if (keyFingerprintFromPem(claimed.pem) !== claimed.fingerprint) {
    throw error(422, 'public_key_pem fingerprint cannot be computed');
  }

  // Proof of possession: signature must verify against the provided key.
  const { parsed, body: raw } = await verifySignedRequestWithKey(event, claimed.pem, MAX_BODY_BYTES);
  if (parsed.keyid !== claimed.fingerprint) {
    throw error(422, 'keyid does not match public_key_pem fingerprint');
  }

  const [session] = await db
    .select({ key_fingerprint: enrollSessions.key_fingerprint })
    .from(enrollSessions)
    .where(eq(enrollSessions.code, code))
    .limit(1);
  if (!session) throw error(404, 'unknown enrollment code');
  if (session.key_fingerprint !== parsed.keyid) {
    throw error(422, 'keyid does not match the enrollment key_fingerprint');
  }

  const nonceOk = await consumeNonce(
    parsed.nonce,
    parsed.keyid,
    new Date(parsed.expires * 1000 + 1000),
  );
  if (!nonceOk) throw error(403, 'replayed nonce');

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw || '{}') as Record<string, unknown>;
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  if (body.enroll_code !== code) throw error(400, 'request body changed during verification');
  const activated = await activateEnrollment(code, claimed.pem, claimed.fingerprint);
  return json(activated, { status: 201 });
};
