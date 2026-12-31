/**
 * File: src/routes/api/v1/integrations/test-connection/+server.ts
 * Purpose: Non-destructive connection test — ClearML auth is tested via
 *          auth.login only; no other provider is contacted.
 * Backlinks: src/lib/server/clearml/client.ts
 * Last: 2025-12-30
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { z } from 'zod';
import { requireCap } from '$lib/server/jobs/service';
import { getClearMLClient, getClearMLConfig } from '$lib/server/clearml/client';
import { recordAudit } from '$lib/server/audit/record';

const bodySchema = z.object({
  integration: z.string().min(1).max(64),
});

export const POST: RequestHandler = async (event) => {
  const session = requireCap(event, 'config:read');

  let body: unknown;
  try {
    body = await event.request.json();
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) throw error(422, 'invalid body: requires { integration }');
  const name = parsed.data.integration.toLowerCase();
  const now = new Date().toISOString();

  if (name !== 'clearml') {
    throw error(400, `live connection test is not implemented for ${name}`);
  }

  const started = Date.now();
  let contactedNetwork = false;
  try {
    getClearMLConfig();
    const client = getClearMLClient();
    // auth.login is the cheapest read-only endpoint; validates credentials.
    contactedNetwork = true;
    await client.requestText('auth.login', {}, { unauthenticated: false });
    const result = {
      integration: 'clearml',
      mode: 'live',
      ok: true,
      status: 'ok',
      checks: { auth: { ok: true, detail: 'auth.login succeeded' } },
      duration_ms: Date.now() - started,
      checked_at: now,
      contacted_network: contactedNetwork,
    };
    await recordAudit({
      event_type: 'integration.test_connection',
      user_id: session.userId,
      detail: { integration: name, mode: 'live', ok: true },
    });
    return json(result);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await recordAudit({
      event_type: 'integration.test_connection',
      user_id: session.userId,
      severity: 'WARNING',
      detail: { integration: name, mode: 'live', ok: false, error: message },
    });
    return json({
      integration: 'clearml',
      mode: 'live',
      ok: false,
      status: 'error',
      checks: { auth: { ok: false, detail: message } },
      duration_ms: Date.now() - started,
      checked_at: now,
      contacted_network: contactedNetwork,
    });
  }
};
