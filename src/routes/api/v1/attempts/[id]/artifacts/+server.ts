/**
 * File: src/routes/api/v1/attempts/[id]/artifacts/+server.ts
 * Purpose: mTLS node artifact metadata upload (inline base64 bounded to 64 KiB,
 *          or an external URI); recorded under the attempt's job and queued in
 *          the outbox for ClearML sync.
 * Backlinks: src/lib/server/attempts/telemetry.ts
 * Last: 2025-12-31
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireNodeCert } from '$lib/server/nodes/auth';
import { jobIdForAttempt, parseArtifact, recordArtifact } from '$lib/server/attempts/telemetry';
import { createUploadGrant } from '$lib/server/attempts/uploads';

export const POST: RequestHandler = async (event) => {
  const node = await requireNodeCert(event);
  const jobId = await jobIdForAttempt(node.workerId, event.params.id);
  let body: unknown;
  try {
    body = await event.request.json();
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  // Spec §4: `{name,size_bytes,sha256}` returns a signed 15-min PUT grant.
  // The legacy inline (`content_base64`) / `uri` metadata form still works.
  const b = (body ?? {}) as Record<string, unknown>;
  if (typeof b.size_bytes === 'number' || typeof b.sha256 === 'string') {
    if (typeof b.name !== 'string' || typeof b.size_bytes !== 'number' || typeof b.sha256 !== 'string') {
      throw error(422, 'artifact grant needs name, size_bytes and sha256');
    }
    const grant = createUploadGrant(event.params.id, { name: b.name, size_bytes: b.size_bytes, sha256: b.sha256 });
    return json(grant, { status: 201 });
  }
  const upload = parseArtifact(body);
  const row = await recordArtifact(event.params.id, jobId, upload);
  return json({ id: row.id, name: row.name, size_bytes: row.size_bytes, sha256: row.sha256 }, { status: 201 });
};
