/**
 * File: src/routes/api/v1/config/[key]/rollback/+server.ts
 * Purpose: Roll back a config key by appending a new revision that copies the
 *          value of the requested historical version (append-only, never mutates).
 * Backlinks: src/lib/db/schema.ts (config_revisions)
 * Last: 2025-12-30
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '$lib/server/db';
import { configRevisions } from '$lib/db/schema';
import { requireCap } from '$lib/server/jobs/service';
import { recordAudit } from '$lib/server/audit/record';

const bodySchema = z.object({ version: z.string().min(1).max(32) });
const KEY_RE = /^[a-zA-Z0-9_.-]{1,128}$/;

export const POST: RequestHandler = async (event) => {
  const session = requireCap(event, 'config:write');
  const key = event.params.key;
  if (!KEY_RE.test(key)) throw error(422, 'invalid config key');

  let body: unknown;
  try {
    body = await event.request.json();
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) throw error(422, 'invalid body: requires { version }');

  const [target] = await db
    .select()
    .from(configRevisions)
    .where(
      and(eq(configRevisions.config_key, key), eq(configRevisions.version, parsed.data.version))
    )
    .limit(1);
  if (!target) throw error(404, `revision ${parsed.data.version} not found for ${key}`);

  const [latest] = await db
    .select({ version: configRevisions.version })
    .from(configRevisions)
    .where(eq(configRevisions.config_key, key))
    .orderBy(desc(configRevisions.applied_at))
    .limit(1);
  const max = Math.max(
    Number.parseInt((latest?.version ?? '0').replace(/^v/, ''), 10) || 0,
    Number.parseInt(parsed.data.version.replace(/^v/, ''), 10) || 0
  );
  const version = String(max + 1);
  const now = new Date();

  await db.insert(configRevisions).values({
    config_key: key,
    value: target.value,
    version,
    applied_by: session.userId,
    applied_at: now,
  });

  await recordAudit({
    event_type: 'config.rolled_back',
    user_id: session.userId,
    detail: { key, from_version: parsed.data.version, new_version: version },
  });

  return json({
    rolled_back: true,
    key,
    from_version: parsed.data.version,
    revision: {
      id: `${key}@${version}`,
      key,
      config_key: key,
      value: target.value,
      version,
      applied_by: session.userId,
      applied_at: now.toISOString(),
    },
  });
};
