/**
 * File: src/routes/api/v1/integrations/test-connection/+server.ts
 * Purpose: Legacy non-destructive connection test entry point — routes to the
 *          integration service (per-integration routes also exist).
 */
import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { z } from 'zod';
import { requireCap } from '$lib/server/jobs/service';
import { assertNotSuspended } from '$lib/server/auth';
import { requireSameOrigin } from '$lib/server/auth/mfa';
import { isIntegrationName } from '$lib/server/integrations/types';
import { runConnectionTest } from '$lib/server/integrations/service';

const bodySchema = z.object({ integration: z.string().min(1).max(64) });

export const POST: RequestHandler = async (event) => {
  const session = requireCap(event, 'config:read');
  await assertNotSuspended(session.userId);
  requireSameOrigin(event);
  let body: unknown;
  try {
    body = await event.request.json();
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) throw error(422, 'invalid body: requires { integration }');
  const name = parsed.data.integration.toLowerCase();
  if (!isIntegrationName(name)) throw error(404, `unknown integration ${name}`);
  const result = await runConnectionTest(name, session.userId);
  return json(result);
};
