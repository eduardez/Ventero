/**
 * File: src/lib/server/attempts/uploads.ts
 * Purpose: PR07 signed artifact upload urls. The node asks for an object key +
 *          short-lived HMAC token bound to (attempt, key, size, sha256); uploading
 *          is a separate PUT carrying the token so the node needs no broad
 *          storage credential. Content is written under ARTIFACT_DIR
 *          (default ./data/artifacts) and only after size/checksum/ownership
 *          validate.
 * Backlinks: src/routes/api/v1/attempts/[id]/artifacts/**, uploads/[token]/**
 * Last: 2025-12-31
 */

import { createHmac, timingSafeEqual, createHash, randomUUID } from 'node:crypto';
import { error } from '@sveltejs/kit';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { db } from '$lib/server/db';
import { artifactReferences, jobAttempts, outbox } from '$lib/db/schema';
import { eq } from 'drizzle-orm';

export const UPLOAD_TOKEN_TTL_MS = 15 * 60 * 1000;
export const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;

interface UploadClaims {
  attempt_id: string;
  object_key: string;
  name: string;
  size_bytes: number;
  sha256: string;
  exp: number;
}

function secret(): string {
  const s = process.env.ARTIFACT_UPLOAD_SECRET || process.env.VENTERO_UPLOAD_SECRET;
  if (!s || s.length < 16) throw error(503, 'artifact upload secret not configured');
  return s;
}

function sign(claims: UploadClaims): string {
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const mac = createHmac('sha256', secret()).update(body).digest('base64url');
  return `${body}.${mac}`;
}

export function artifactDir(): string {
  return process.env.ARTIFACT_DIR || path.join(process.cwd(), 'data', 'artifacts');
}

/** Create a signed upload grant for an attempt. */
export function createUploadGrant(
  attemptId: string,
  input: { name: string; size_bytes: number; sha256: string; now?: number }
): { object_key: string; upload_url: string; expires_at: string } {
  if (!/^[a-f0-9]{64}$/.test(input.sha256)) throw error(422, 'sha256 must be 64 hex chars');
  if (!Number.isInteger(input.size_bytes) || input.size_bytes < 0 || input.size_bytes > MAX_UPLOAD_BYTES) {
    throw error(413, 'size_bytes out of range');
  }
  const objectKey = `${attemptId}/${randomUUID()}-${input.name.replace(/[^A-Za-z0-9._-]/g, '_')}`;
  const exp = (input.now ?? Date.now()) + UPLOAD_TOKEN_TTL_MS;
  const token = sign({ attempt_id: attemptId, object_key: objectKey, name: input.name, size_bytes: input.size_bytes, sha256: input.sha256, exp });
  return { object_key: objectKey, upload_url: `/api/v1/uploads/${token}`, expires_at: new Date(exp).toISOString() };
}

/** Verify a token; throws 401/403 on tamper/expiry. */
export function verifyUploadToken(token: string, now = Date.now()): UploadClaims {
  const [body, mac] = token.split('.');
  if (!body || !mac) throw error(401, 'malformed upload token');
  const expected = createHmac('sha256', secret()).update(body).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw error(403, 'invalid upload token');
  let claims: UploadClaims;
  try {
    claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as UploadClaims;
  } catch {
    throw error(401, 'malformed upload token payload');
  }
  if (!claims.attempt_id || !claims.object_key || !claims.name || !claims.sha256 || claims.exp <= now) {
    throw error(403, 'upload token expired or incomplete');
  }
  return claims;
}

/** Validate uploaded bytes against token size/checksum, then write to disk. */
export async function receiveUpload(token: string, bytes: Buffer): Promise<{ path: string; upload: UploadClaims }> {
  const claims = verifyUploadToken(token);
  if (bytes.length !== claims.size_bytes) throw error(413, 'uploaded size does not match grant');
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== claims.sha256) throw error(422, 'uploaded checksum does not match grant');
  const target = path.join(artifactDir(), claims.object_key);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, bytes);
  // Register the stored object under the attempt so finish can validate it.
  const [attempt] = await db
    .select({ job_id: jobAttempts.job_id })
    .from(jobAttempts)
    .where(eq(jobAttempts.attempt_id, claims.attempt_id))
    .limit(1);
  if (!attempt) throw error(404, 'attempt for upload grant not found');
  const name = claims.name;
  await db.transaction(async (tx) => {
    await tx.insert(artifactReferences).values({
      job_id: attempt.job_id,
      attempt_id: claims.attempt_id,
      kind: 'upload',
      name,
      uri: claims.object_key,
      size_bytes: claims.size_bytes,
      sha256: claims.sha256,
    });
    await tx.insert(outbox).values({
      attempt_id: claims.attempt_id,
      type: 'clearml_export',
      payload: {
        kind: 'artifact',
        name,
        artifact_kind: 'upload',
        uri: claims.object_key,
        size_bytes: claims.size_bytes,
        sha256: claims.sha256,
      },
    });
  });
  return { path: target, upload: claims };
}
