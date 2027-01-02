/**
 * File: src/routes/api/v1/queues/[name]/+server.ts
 * Purpose: Admin ClearML queue policy mutation — enable/disable and project /
 *          role bindings plus display metadata. Authorization metadata only:
 *          never creates, deletes or substitutes ClearML queues.
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { z } from 'zod';
import { requireCap } from '$lib/server/jobs/service';
import { assertNotSuspended } from '$lib/server/auth';
import { requireSameOrigin } from '$lib/server/auth/mfa';
import { recordAudit } from '$lib/server/audit/record';
import {
  hardwareRequirementsSchema,
  projectBindingsSchema,
  updateQueuePolicy,
} from '$lib/server/queues/catalog';

const patchSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    description: z.string().max(512).optional(),
    hardware_requirements: hardwareRequirementsSchema.optional(),
    project_bindings: projectBindingsSchema.optional(),
  })
  .refine((body) => Object.keys(body).length > 0, 'at least one field is required');

export const PUT: RequestHandler = async (event) => {
  const session = requireCap(event, 'config:write');
  await assertNotSuspended(session.userId);
  requireSameOrigin(event);
  const name = event.params.name?.trim();
  if (!name) throw error(422, 'queue name required');
  let body: unknown;
  try {
    body = await event.request.json();
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const parsed = patchSchema.safeParse(body);
  if (!parsed.success) throw error(422, `invalid body: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
  let updated;
  try {
    updated = await updateQueuePolicy({
      queueName: name,
      actor: session.userId,
      enabled: parsed.data.enabled,
      description: parsed.data.description,
      hardwareRequirements: parsed.data.hardware_requirements,
      bindings: parsed.data.project_bindings,
    });
  } catch (e) {
    throw error(404, e instanceof Error ? e.message : 'unknown queue policy');
  }
  await recordAudit({
    event_type: 'queue.policy_updated',
    user_id: session.userId,
    detail: {
      queue_name: name,
      enabled: updated.enabled,
      bindings: parsed.data.project_bindings ?? null,
    },
  });
  return json({ queue_name: updated.queue_name, enabled: updated.enabled });
};
