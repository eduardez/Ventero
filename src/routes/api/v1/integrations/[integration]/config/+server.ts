/**
 * File: src/routes/api/v1/integrations/[integration]/config/+server.ts
 * Purpose: GET integration config + revisions (masked secrets, env basics);
 *          PUT validates (Zod + SSRF) and appends a numbered revision + audit.
 */
import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireCap } from '$lib/server/jobs/service';
import { assertNotSuspended } from '$lib/server/auth';
import { requireSameOrigin } from '$lib/server/auth/mfa';
import { isIntegrationName } from '$lib/server/integrations/types';
import {
  IntegrationError,
  getIntegrationView,
  listIntegrationRevisions,
  saveIntegrationConfig,
} from '$lib/server/integrations/service';
import { invalidateIntegrationCache } from '$lib/server/integrations/runtime';

function integrationParam(event: { params: { integration?: string } }) {
  const name = (event.params.integration ?? '').toLowerCase();
  if (!isIntegrationName(name)) throw error(404, 'unknown integration');
  return name;
}

export const GET: RequestHandler = async (event) => {
  requireCap(event, 'config:read');
  const integration = integrationParam(event);
  const [view, revisions] = await Promise.all([
    getIntegrationView(integration),
    listIntegrationRevisions(integration),
  ]);
  return json({
    integration: view,
    revisions: revisions.map((r) => ({
      id: r.id,
      version: r.version,
      change_type: r.change_type,
      changed_by: r.changed_by,
      summary: r.summary,
      created_at: r.created_at.toISOString(),
    })),
  });
};

export const PUT: RequestHandler = async (event) => {
  const session = requireCap(event, 'config:write');
  await assertNotSuspended(session.userId);
  requireSameOrigin(event);
  const integration = integrationParam(event);
  let body: unknown;
  try {
    body = await event.request.json();
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const config = body && typeof body === 'object' && 'config' in body ? (body as { config: unknown }).config : body;
  try {
    const result = await saveIntegrationConfig({ integration, config, actor: session.userId });
    invalidateIntegrationCache(integration);
    return json({ integration: result.view, changed: result.changed });
  } catch (e) {
    if (e instanceof IntegrationError) throw error(e.status, e.message);
    throw e;
  }
};
