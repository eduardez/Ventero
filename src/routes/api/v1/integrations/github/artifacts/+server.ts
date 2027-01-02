/**
 * File: src/routes/api/v1/integrations/github/artifacts/+server.ts
 * Purpose: List approved run artifacts and revoke one (never deletes rows).
 */
import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { z } from 'zod';
import { requireCap } from '$lib/server/jobs/service';
import { assertNotSuspended } from '$lib/server/auth';
import { requireSameOrigin } from '$lib/server/auth/mfa';
import { listApprovedArtifacts, revokeApprovedArtifact } from '$lib/server/integrations/service';

export const GET: RequestHandler = async (event) => {
  requireCap(event, 'config:read');
  return json({ artifacts: await listApprovedArtifacts() });
};

const revokeSchema = z.object({ id: z.string().uuid() });

export const POST: RequestHandler = async (event) => {
  const session = requireCap(event, 'config:write');
  await assertNotSuspended(session.userId);
  requireSameOrigin(event);
  let body: unknown;
  try {
    body = await event.request.json();
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const parsed = revokeSchema.safeParse(body);
  if (!parsed.success) throw error(422, 'invalid body: requires { id }');
  const ok = await revokeApprovedArtifact(parsed.data.id, session.userId);
  if (!ok) throw error(404, 'artifact not found');
  return json({ revoked: true });
};
