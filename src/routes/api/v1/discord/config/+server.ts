/**
 * File: src/routes/api/v1/discord/config/+server.ts
 * Purpose: Admin-only operational submission kill switch (`discord.submissions`).
 *          Persists a config revision checked server-side by submit/preview/confirm.
 * Backlinks: src/lib/server/discord/projects.ts, src/lib/server/config/router.ts,
 *            src/routes/api/v1/config/**
 * Last: 2027-01-01
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { z } from 'zod';
import { requireCap } from '$lib/server/jobs/service';
import { requireSameOrigin } from '$lib/server/auth/mfa';
import { assertNotSuspended } from '$lib/server/auth';
import { setSubmissionsSwitch } from '$lib/server/discord/projects';
import { recordAudit } from '$lib/server/audit/record';

const patchSchema = z.object({ submissions_enabled: z.boolean() });

export const PUT: RequestHandler = async (event) => {
  const session = requireCap(event, 'config:write');
  await assertNotSuspended(session.userId);
  requireSameOrigin(event);
  let body: unknown;
  try {
    body = await event.request.json();
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const parsed = patchSchema.safeParse(body);
  if (!parsed.success) throw error(422, 'invalid body: { submissions_enabled: boolean }');
  await setSubmissionsSwitch(parsed.data.submissions_enabled, session.userId);
  await recordAudit({
    event_type: 'discord.submissions_switch',
    user_id: session.userId,
    detail: { enabled: parsed.data.submissions_enabled },
  });
  return json({ submissions_enabled: parsed.data.submissions_enabled });
};
