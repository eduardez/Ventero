/**
 * File: src/routes/api/v1/integrations/+server.ts
 * Purpose: Admin integration inventory — DB-backed versioned config views,
 *          masked secrets only, env bot basics read-only. Backfills legacy
 *          config_revisions once (idempotent) before listing.
 * Backlinks: src/lib/server/integrations/service.ts
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireCap } from '$lib/server/jobs/service';
import { migrateLegacyIntegrations, listIntegrationViews } from '$lib/server/integrations/service';

export const GET: RequestHandler = async (event) => {
  requireCap(event, 'config:read');
  try {
    await migrateLegacyIntegrations('system.migration');
  } catch {
    // migration is best-effort; views still render from defaults
  }
  const integrations = await listIntegrationViews();
  return json({ integrations });
};
