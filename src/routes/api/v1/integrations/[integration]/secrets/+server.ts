/**
 * File: src/routes/api/v1/integrations/[integration]/secrets/+server.ts
 * Purpose: Write-only secret entry/rotation/deletion. Values are envelope
 *          encrypted at rest; responses only ever return masked last-4 values.
 */
import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { z } from 'zod';
import { requireCap } from '$lib/server/jobs/service';
import { assertNotSuspended } from '$lib/server/auth';
import { requireSameOrigin } from '$lib/server/auth/mfa';
import { recordAudit } from '$lib/server/audit/record';
import {
  INTEGRATION_SECRET_KEYS,
  isIntegrationName,
  type IntegrationName,
} from '$lib/server/integrations/types';
import { putSecret, deleteSecret, listSecretsMasked } from '$lib/server/integrations/store';
import { invalidateIntegrationCache } from '$lib/server/integrations/runtime';

const putSchema = z.object({
  key: z.string().min(1).max(64),
  value: z.string().min(1).max(4096),
});
const deleteSchema = z.object({ key: z.string().min(1).max(64) });

function integrationParam(event: { params: { integration?: string } }): IntegrationName {
  const name = (event.params.integration ?? '').toLowerCase();
  if (!isIntegrationName(name)) throw error(404, 'unknown integration');
  return name;
}

export const GET: RequestHandler = async (event) => {
  requireCap(event, 'config:read');
  const integration = integrationParam(event);
  return json({ secrets: await listSecretsMasked(integration) });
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
  const parsed = putSchema.safeParse(body);
  if (!parsed.success) throw error(422, 'invalid body: requires { key, value }');
  if (!INTEGRATION_SECRET_KEYS[integration].includes(parsed.data.key)) {
    throw error(422, `secret key ${parsed.data.key} is not allowed for ${integration}`);
  }
  try {
    const saved = await putSecret({
      integration,
      key: parsed.data.key,
      value: parsed.data.value,
      actor: session.userId,
    });
    invalidateIntegrationCache(integration);
    await recordAudit({
      event_type: 'integration.secret_rotated',
      user_id: session.userId,
      detail: { integration, key: parsed.data.key, version: saved.version },
    });
    return json({ secret: saved });
  } catch (e) {
    throw error(503, e instanceof Error ? e.message : 'secret storage unavailable');
  }
};

export const DELETE: RequestHandler = async (event) => {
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
  const parsed = deleteSchema.safeParse(body);
  if (!parsed.success) throw error(422, 'invalid body: requires { key }');
  const removed = await deleteSecret({ integration, key: parsed.data.key });
  invalidateIntegrationCache(integration);
  if (removed) {
    await recordAudit({
      event_type: 'integration.secret_deleted',
      user_id: session.userId,
      detail: { integration, key: parsed.data.key },
    });
  }
  return json({ removed });
};
