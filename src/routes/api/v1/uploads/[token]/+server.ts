/**
 * File: src/routes/api/v1/uploads/[token]/+server.ts
 * Purpose: PR07 signed artifact PUT. The token itself authenticates the write
 *          (no session/cert), and size + sha256 must match the grant. Content
 *          is not parsed or executed server-side.
 * Backlinks: src/lib/server/attempts/uploads.ts
 * Last: 2025-12-31
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { receiveUpload } from '$lib/server/attempts/uploads';

export const PUT: RequestHandler = async (event) => {
  const buf = Buffer.from(await event.request.arrayBuffer());
  const { upload } = await receiveUpload(event.params.token, buf);
  return json({ object_key: upload.object_key, size_bytes: upload.size_bytes, sha256: upload.sha256 }, { status: 201 });
};
