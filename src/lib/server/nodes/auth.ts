/**
 * File: src/lib/server/nodes/auth.ts
 * Purpose: Node mTLS identity — extracts the client certificate presented by
 *          Cloudflare (RFC 9440 `Client-Cert` header, legacy `Cf-Client-Cert-*`
 *          headers) or the TLS-terminated fallback, hashes its DER, and resolves
 *          it to a non-revoked, non-expired `node_credentials` row. Never trusts
 *          identity headers (`X-Discord-User-ID`, `X-Node-Id`, ...).
 * Backlinks: src/routes/api/v1/node/**, docs/decisions/0012-maritornes-comunidad.md
 * Last: 2025-12-31
 */

import { error } from '@sveltejs/kit';
import { createHash } from 'node:crypto';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { nodeCredentials, workers } from '$lib/db/schema';

export interface NodeIdentity {
  workerId: string;
  workerName: string;
  certFingerprint: string;
  certExpiresAt: Date;
}

/**
 * Parse RFC 9440 `Client-Cert` structured field: `:base64DER:`.
 * Returns null on any malformed value.
 */
export function parseClientCertHeader(value: string | null): Buffer | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith(':') || !trimmed.endsWith(':')) return null;
  const b64 = trimmed.slice(1, -1).trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  try {
    const der = Buffer.from(b64, 'base64');
    return der.length > 0 ? der : null;
  } catch {
    return null;
  }
}

/** Extract the client certificate DER from trusted proxy headers only. */
export function extractClientCertDer(headers: Headers): Buffer | null {
  // 1. TLS terminated at our own ingress: Nginx/Envoy pass the DER base64.
  const direct = headers.get('x-client-cert-der');
  if (direct) {
    try {
      const der = Buffer.from(direct.trim(), 'base64');
      if (der.length > 0) return der;
    } catch {
      /* ignore */
    }
  }
  // 2. Cloudflare RFC 9440 Client-Cert.
  const rfc = parseClientCertHeader(headers.get('client-cert'));
  if (rfc) return rfc;
  // 3. Cloudflare legacy headers.
  const legacy = headers.get('cf-client-cert-der-base64');
  if (legacy) {
    try {
      const der = Buffer.from(legacy.trim(), 'base64');
      if (der.length > 0) return der;
    } catch {
      /* ignore */
    }
  }
  return null;
}

export function fingerprintDer(der: Buffer): string {
  return createHash('sha256').update(der).digest('hex');
}

/** Normalize a proxy-provided sha256 fingerprint (hex or base64) to hex. */
export function normalizeProvidedFingerprint(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  const compact = trimmed.replace(/[\s:]/g, '');
  if (/^[0-9a-fA-F]{64}$/.test(compact)) return compact.toLowerCase();
  try {
    const buf = Buffer.from(trimmed, 'base64');
    if (buf.length === 32) return buf.toString('hex');
  } catch {
    /* ignore */
  }
  return null;
}

export interface NodeAuthEvent {
  request: Request;
}

/**
 * Resolve the calling node from its client certificate.
 * 401 when no certificate is presented; 403 when unknown/revoked/expired.
 */
export async function requireNodeCert(event: NodeAuthEvent): Promise<NodeIdentity> {
  const headers = event.request.headers;
  const der = extractClientCertDer(headers);
  let fingerprint: string | null = der ? fingerprintDer(der) : null;
  if (!fingerprint) {
    // Some proxies pass only the fingerprint after verifying the chain.
    fingerprint = normalizeProvidedFingerprint(headers.get('cf-client-cert-sha256'));
  }
  if (!fingerprint) {
    throw error(401, 'client certificate required');
  }

  const [cred] = await db
    .select()
    .from(nodeCredentials)
    .where(eq(nodeCredentials.cert_fingerprint, fingerprint))
    .limit(1);
  if (!cred) {
    throw error(403, 'unknown node certificate');
  }
  if (cred.revoked_at) {
    throw error(403, 'node certificate revoked');
  }
  if (cred.expires_at.getTime() <= Date.now()) {
    throw error(403, 'node certificate expired');
  }

  const [worker] = await db.select().from(workers).where(eq(workers.id, cred.worker_id)).limit(1);
  if (!worker) {
    throw error(403, 'node certificate has no worker');
  }

  return {
    workerId: worker.id,
    workerName: worker.name,
    certFingerprint: fingerprint,
    certExpiresAt: cred.expires_at,
  };
}

/** SQL predicate for "currently valid credential" (used by dashboards/tests). */
export const validCredentialPredicate = () =>
  and(isNull(nodeCredentials.revoked_at), gt(nodeCredentials.expires_at, new Date()));
