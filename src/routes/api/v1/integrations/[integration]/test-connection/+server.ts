/**
 * File: src/routes/api/v1/integrations/[integration]/test-connection/+server.ts
 * Purpose: Run non-destructive connection test, persist status (one banner
 *          state per integration) and audit the outcome.
 */
import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireCap } from '$lib/server/jobs/service';
import { assertNotSuspended } from '$lib/server/auth';
import { requireSameOrigin } from '$lib/server/auth/mfa';
import { isIntegrationName } from '$lib/server/integrations/types';
import { runConnectionTest } from '$lib/server/integrations/service';
import { invalidateIntegrationCache } from '$lib/server/integrations/runtime';

export const POST: RequestHandler = async (event) => {
  const session = requireCap(event, 'config:read');
  await assertNotSuspended(session.userId);
  requireSameOrigin(event);
  const name = (event.params.integration ?? '').toLowerCase();
  if (!isIntegrationName(name)) throw error(404, 'unknown integration');
  const result = await runConnectionTest(name, session.userId);
  invalidateIntegrationCache(name);
  return json(result);
};
