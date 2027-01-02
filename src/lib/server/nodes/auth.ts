/**
 * File: src/lib/server/nodes/auth.ts
 * Purpose: RFC 9421 node request authentication (contracts/rfc9421/PROFILE.md):
 *          verify Signature-Input/Signature sig1, resolve keyid to a live
 *          node_credentials row, consume the nonce atomically in Postgres,
 *          recompute Content-Digest/content-length, then verify ECDSA P-256.
 *          Identity comes only from the verified key; never from headers/body.
 * Backlinks: src/lib/server/nodes/signature.ts, contracts/rfc9421/PROFILE.md
 */

import { error } from '@sveltejs/kit';
import { eq, lt } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { nodeCredentials, nodeRequestNonces, workers } from '$lib/db/schema';
import {
  MAX_SIGNATURE_HEADER_BYTES,
  checkTemporal,
  getHeader,
  parseSignatureInput,
  parseSignatureHeader,
  verifyBodyIntegrity,
  buildRequestSignatureBase,
  verifySignatureBase,
  validateCoveredComponents,
  type SigInputParsed,
} from './signature';

export const KEY_OVERLAP_MS = 7 * 24 * 60 * 60 * 1000;

export interface NodeIdentity {
  workerId: string;
  workerName: string;
  keyFingerprint: string;
}

export interface NodeAuthEvent {
  request: Request;
}

interface HeaderEnvelope {
  parsed: SigInputParsed;
  signature: Buffer;
  targetUrl: string;
}

/** Steps 1-2-4: header caps, strict sfv parse, temporal window. 401 malformed, 403 temporal. */
function parseHeaderEnvelope(event: NodeAuthEvent, now: number): HeaderEnvelope {
  const headers = event.request.headers;
  const siRaw = headers.get('signature-input');
  const sigRaw = headers.get('signature');
  if (!siRaw || !sigRaw) throw error(401, 'missing signature headers');
  if (
    Buffer.byteLength(siRaw, 'utf8') > MAX_SIGNATURE_HEADER_BYTES ||
    Buffer.byteLength(sigRaw, 'utf8') > MAX_SIGNATURE_HEADER_BYTES
  ) {
    throw error(401, 'signature headers too large');
  }

  let parsed: SigInputParsed;
  let signature: Buffer;
  try {
    parsed = parseSignatureInput(siRaw);
    signature = parseSignatureHeader(sigRaw);
  } catch (e) {
    throw error(401, e instanceof Error ? e.message : 'malformed signature headers');
  }

  const temporal = checkTemporal(parsed, now);
  if (temporal) throw error(403, temporal);

  const reqUrl = new URL(event.request.url);
  const host = getHeader(headers, 'host') ?? reqUrl.host;
  const targetUrl = `${reqUrl.protocol}//${host}${reqUrl.pathname}${reqUrl.search}`;
  return { parsed, signature, targetUrl };
}

/**
 * Steps 6-7: body cap, covered components, digest/length recompute, then
 * signature verify. Returns raw body text (request body is consumed once).
 */
async function verifyBodyAndSignature(
  event: NodeAuthEvent,
  env: HeaderEnvelope,
  publicKeyPem: string,
  maxBodyBytes: number,
): Promise<string> {
  const rawBody = event.request.method === 'GET' || event.request.method === 'HEAD'
    ? ''
    : await event.request.text();
  if (Buffer.byteLength(rawBody, 'utf8') > maxBodyBytes) throw error(413, 'request body too large');
  const body = Buffer.from(rawBody, 'utf8');
  const headers = event.request.headers;

  try {
    validateCoveredComponents(env.parsed.components, body.length > 0);
    verifyBodyIntegrity(headers, body);
  } catch (e) {
    throw error(401, e instanceof Error ? e.message : 'invalid body digest');
  }

  let base: string;
  try {
    base = buildRequestSignatureBase(env.parsed, {
      method: event.request.method,
      url: env.targetUrl,
      headers,
    });
  } catch (e) {
    throw error(401, e instanceof Error ? e.message : 'invalid signature base');
  }
  if (!verifySignatureBase(base, env.signature, publicKeyPem)) {
    throw error(401, 'invalid request signature');
  }
  return rawBody;
}

/**
 * Atomically consume a single-use nonce. Returns false on replay (row already
 * present). Lazily deletes expired rows before inserting.
 */
export async function consumeNonce(
  nonce: string,
  keyFingerprint: string,
  expiresAt: Date,
  now = new Date(),
): Promise<boolean> {
  await db.delete(nodeRequestNonces).where(lt(nodeRequestNonces.expires_at, now));
  const inserted = await db
    .insert(nodeRequestNonces)
    .values({ nonce, key_fingerprint: keyFingerprint, expires_at: expiresAt })
    .onConflictDoNothing()
    .returning({ nonce: nodeRequestNonces.nonce });
  return inserted.length > 0;
}

/**
 * Verify signature against an explicitly supplied public key (used by
 * enroll/activate where no credential row exists yet). Does NOT consume nonce
 * or resolve identity; caller checks keyid binding then consumes nonce.
 */
export async function verifySignedRequestWithKey(
  event: NodeAuthEvent,
  publicKeyPem: string,
  maxBodyBytes: number,
  now = Math.floor(Date.now() / 1000),
): Promise<{ parsed: SigInputParsed; body: string }> {
  const env = parseHeaderEnvelope(event, now);
  const body = await verifyBodyAndSignature(event, env, publicKeyPem, maxBodyBytes);
  return { parsed: env.parsed, body };
}

/**
 * Full node authentication per profile verification order:
 * header caps/parse → temporal → keyid→credential (403) → nonce (403)
 * → digest → signature (401). Returns identity + raw body string.
 */
export async function requireNodeSignature(
  event: NodeAuthEvent,
  opts: { maxBodyBytes?: number } = {},
): Promise<{ node: NodeIdentity; body: string }> {
  const nowSec = Math.floor(Date.now() / 1000);
  const env = parseHeaderEnvelope(event, nowSec);

  const [cred] = await db
    .select()
    .from(nodeCredentials)
    .where(eq(nodeCredentials.key_fingerprint, env.parsed.keyid))
    .limit(1);
  if (!cred || !cred.public_key_pem) {
    throw error(403, 'unknown node key');
  }
  if (cred.revoked_at) {
    throw error(403, 'node key revoked');
  }
  if (cred.superseded_at && cred.superseded_at.getTime() + KEY_OVERLAP_MS <= Date.now()) {
    throw error(403, 'node key superseded');
  }
  if (cred.expires_at && cred.expires_at.getTime() <= Date.now()) {
    throw error(403, 'node key expired');
  }

  const nonceOk = await consumeNonce(
    env.parsed.nonce,
    env.parsed.keyid,
    new Date(env.parsed.expires * 1000 + 1000),
  );
  if (!nonceOk) {
    throw error(403, 'replayed nonce');
  }

  const body = await verifyBodyAndSignature(event, env, cred.public_key_pem, opts.maxBodyBytes ?? 64 * 1024);

  const [worker] = await db.select().from(workers).where(eq(workers.id, cred.worker_id)).limit(1);
  if (!worker) {
    throw error(403, 'node key has no worker');
  }

  return {
    node: { workerId: worker.id, workerName: worker.name, keyFingerprint: env.parsed.keyid },
    body,
  };
}
