/**
 * File: src/routes/api/v1/integrations/[integration]/rollback/+server.ts
 * Purpose: Restore a previous non-secret config revision as a new appended version.
 */
import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { z } from 'zod';
import { requireCap } from '$lib/server/jobs/service';
import { assertNotSuspended } from '$lib/server/auth';
import { requireSameOrigin } from '$lib/server/auth/mfa';
import { isIntegrationName } from '$lib/server/integrations/types';
import { IntegrationError, rollbackIntegrationConfig } from '$lib/server/integrations/service';
import { invalidateIntegrationCache } from '$lib/server/integrations/runtime';

const bodySchema = z.object({ version: z.number().int().positive() });

export const POST: RequestHandler = async (event) => {
  const session = requireCap(event, 'config:write');
  await assertNotSuspended(session.userId);
  requireSameOrigin(event);
  const name = (event.params.integration ?? '').toLowerCase();
  if (!isIntegrationName(name)) throw error(404, 'unknown integration');
  let body: unknown;
  try {
    body = await event.request.json();
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) throw error(422, 'invalid body: requires { version }');
  try {
    const result = await rollbackIntegrationConfig({ integration: name, version: parsed.data.version, actor: session.userId });
    invalidateIntegrationCache(name);
    return json({ integration: result.view });
  } catch (e) {
    if (e instanceof IntegrationError) throw error(e.status, e.message);
    throw e;
  }
};
