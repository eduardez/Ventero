/**
 * File: src/routes/api/v1/integrations/discord/commands/+server.ts
 * Purpose: Controlled guild command registration — GET returns planned diff
 *          against live guild commands, POST applies only when DEV allowlist
 *          matches and body carries { apply: true }. Never global commands.
 */
import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { z } from 'zod';
import { requireCap } from '$lib/server/jobs/service';
import { assertNotSuspended } from '$lib/server/auth';
import { requireSameOrigin } from '$lib/server/auth/mfa';
import { recordAudit } from '$lib/server/audit/record';
import { discordBotConfig, discordRegistrationAllowlist } from '$lib/server/discord/config';
import { MANAGED_COMMANDS, planCommands, type RemoteCommand } from '$lib/server/discord/commands';
import { discordRest } from '$lib/server/discord/rest';

const applySchema = z.object({ apply: z.boolean().optional() });

async function remoteCommands(fetchImpl?: typeof fetch): Promise<RemoteCommand[]> {
  const cfg = discordBotConfig();
  const allow = discordRegistrationAllowlist();
  return discordRest<RemoteCommand[]>(`/applications/${allow.applicationId}/guilds/${allow.guildId}/commands`, {
    botToken: cfg.botToken,
    fetchImpl,
  });
}

export const GET: RequestHandler = async (event) => {
  requireCap(event, 'config:read');
  try {
    const allow = discordRegistrationAllowlist();
    const remote = await remoteCommands();
    const plan = planCommands(MANAGED_COMMANDS, remote);
    return json({ target: allow, plan });
  } catch (e) {
    throw error(503, e instanceof Error ? e.message : 'command registration unavailable');
  }
};

export const POST: RequestHandler = async (event) => {
  const session = requireCap(event, 'config:write');
  await assertNotSuspended(session.userId);
  requireSameOrigin(event);
  let body: unknown = {};
  try {
    body = await event.request.json();
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const parsed = applySchema.safeParse(body);
  if (!parsed.success) throw error(422, 'invalid body');
  try {
    const allow = discordRegistrationAllowlist();
    const cfg = discordBotConfig();
    const remote = await remoteCommands();
    const plan = planCommands(MANAGED_COMMANDS, remote);
    if (!parsed.data.apply) return json({ target: allow, plan, applied: false });
    const toWrite = plan.next;
    await discordRest<unknown>(`/applications/${allow.applicationId}/guilds/${allow.guildId}/commands`, {
      method: 'PUT',
      body: toWrite,
      botToken: cfg.botToken,
    });
    await recordAudit({
      event_type: 'integration.discord_commands_applied',
      user_id: session.userId,
      detail: { target: allow, count: toWrite.length },
    });
    return json({ target: allow, plan, applied: true, count: toWrite.length });
  } catch (e) {
    throw error(503, e instanceof Error ? e.message : 'command registration unavailable');
  }
};
