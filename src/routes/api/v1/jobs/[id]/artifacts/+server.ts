/**
 * File: src/routes/api/v1/jobs/[id]/artifacts/+server.ts
 * Purpose: Artifact references for a job — GET list, GET ?download=<name> or id
 *          to download stored content (data: URIs only; external URIs return metadata only).
 * Backlinks: src/lib/server/jobs/service.ts, src/lib/db/schema.ts
 * Last: 2025-12-30
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { asc, and, eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { artifactReferences } from '$lib/db/schema';
import { getJobOr404, requireJobRead } from '$lib/server/jobs/service';

function artifactView(a: typeof artifactReferences.$inferSelect) {
  return {
    id: a.id,
    kind: a.kind,
    name: a.name,
    uri: a.uri,
    size_bytes: a.size_bytes,
    sha256: a.sha256,
    attempt_id: a.attempt_id,
    created_at: a.created_at.toISOString(),
  };
}

/** GET /api/v1/jobs/[id]/artifacts — list, or download a stored artifact. */
export const GET: RequestHandler = async (event) => {
  const job = await getJobOr404(event.params.id);
  requireJobRead(event, job.owner_discord_user_id);

  const download = event.url.searchParams.get('download');
  if (download) {
    const [art] = /^[0-9a-f-]{36}$/i.test(download)
      ? await db
          .select()
          .from(artifactReferences)
          .where(and(eq(artifactReferences.job_id, job.id), eq(artifactReferences.id, download)))
          .limit(1)
      : await db
          .select()
          .from(artifactReferences)
          .where(and(eq(artifactReferences.job_id, job.id), eq(artifactReferences.name, download)))
          .limit(1);
    if (!art) throw error(404, 'artifact not found');
    // Never fetch arbitrary external URLs from here; only inline content is downloadable.
    if (!art.uri.startsWith('data:')) {
      throw error(409, 'artifact content is not stored inline; metadata only');
    }
    const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(art.uri);
    if (!match) throw error(500, 'stored artifact data URI is malformed');
    const [, mime = 'application/octet-stream', isBase64, payload] = match;
    const body = isBase64 ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload));
    const filename = art.name.replace(/[^A-Za-z0-9._-]/g, '_');
    return new Response(body, {
      headers: {
        'content-type': mime,
        'content-disposition': `attachment; filename="${filename}"`,
        'x-content-type-options': 'nosniff',
      },
    });
  }

  const rows = await db
    .select()
    .from(artifactReferences)
    .where(eq(artifactReferences.job_id, job.id))
    .orderBy(asc(artifactReferences.created_at));
  return json({ artifacts: rows.map(artifactView) });
};
