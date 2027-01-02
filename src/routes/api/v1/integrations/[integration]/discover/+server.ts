/**
 * File: src/routes/api/v1/integrations/[integration]/discover/+server.ts
 * Purpose: Read-only provider discovery — Discord channels/roles via bot REST,
 *          GitHub App installations/repos, ClearML projects/queues/workers.
 */
import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireCap } from '$lib/server/jobs/service';
import { isIntegrationName } from '$lib/server/integrations/types';
import {
  discoverClearMl,
  discoverGitHub,
  listGuildChannels,
  listGuildRoles,
} from '$lib/server/integrations/service';

export const GET: RequestHandler = async (event) => {
  requireCap(event, 'config:read');
  const name = (event.params.integration ?? '').toLowerCase();
  if (!isIntegrationName(name)) throw error(404, 'unknown integration');
  try {
    if (name === 'discord') {
      const [channels, roles] = await Promise.all([listGuildChannels(), listGuildRoles()]);
      return json({ integration: 'discord', channels, roles });
    }
    if (name === 'github') return json({ integration: 'github', ...(await discoverGitHub()) });
    return json({ integration: 'clearml', ...(await discoverClearMl()) });
  } catch (e) {
    throw error(503, e instanceof Error ? e.message : 'discovery unavailable');
  }
};
