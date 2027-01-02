/**
 * File: src/routes/(dashboard)/integrations/+page.server.ts
 * Purpose: Admin Integrations dashboard load — config views + masked secrets.
 *          Layout already enforces allowlisted admin session.
 */
import type { PageServerLoad } from './$types';
import { migrateLegacyIntegrations, listIntegrationViews } from '$lib/server/integrations/service';

export const load: PageServerLoad = async () => {
  try {
    await migrateLegacyIntegrations('system.migration');
  } catch {
    /* best effort; views still render from defaults */
  }
  const integrations = await listIntegrationViews();
  return { integrations };
};
