/**
 * File: src/routes/api/v1/config/[key]/+server.ts
 * Purpose: Versioned config writes — PUT /api/v1/config/[key] appends a new
 *          revision (critical keys require explicit confirm: true). GET returns
 *          the key's revision history.
 * Backlinks: src/lib/server/audit/record.ts, src/lib/db/schema.ts
 * Last: 2025-12-30
 */

import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '$lib/server/db';
import { configRevisions } from '$lib/db/schema';
import { requireCap } from '$lib/server/jobs/service';
import { recordAudit } from '$lib/server/audit/record';

const putSchema = z.object({
  value: z.unknown(),
  confirm: z.boolean().optional(),
});

const CRITICAL_KEYS: Record<string, true> = {
  'security.trust_placement': true,
  'quota.defaults': true,
  'scheduler.policy': true,
};

const KEY_RE = /^[a-zA-Z0-9_.-]{1,128}$/;

function nextVersion(versions: string[]): string {
  let max = 0;
  for (const v of versions) {
    const n = Number.parseInt(v.replace(/^v/, ''), 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return String(max + 1);
}

export const GET: RequestHandler = async (event) => {
  requireCap(event, 'config:read');
  const key = event.params.key;
  if (!KEY_RE.test(key)) throw error(422, 'invalid config key');
  const rows = await db
    .select()
    .from(configRevisions)
    .where(eq(configRevisions.config_key, key))
    .orderBy(desc(configRevisions.applied_at));
  return json({
    key,
    revisions: rows.map((r) => ({
      id: `${r.config_key}@${r.version}`,
      key: r.config_key,
      config_key: r.config_key,
      value: r.value,
      version: r.version,
      applied_by: r.applied_by,
      applied_at: r.applied_at.toISOString(),
    })),
  });
};

export const PUT: RequestHandler = async (event) => {
  const session = requireCap(event, 'config:write');
  const key = event.params.key;
  if (!KEY_RE.test(key)) throw error(422, 'invalid config key');

  let body: unknown;
  try {
    body = await event.request.json();
  } catch {
    throw error(400, 'request body must be valid JSON');
  }
  const parsed = putSchema.safeParse(body);
  if (!parsed.success) throw error(422, 'invalid body: requires { value }');
  const isCritical = CRITICAL_KEYS[key] === true;
  if (isCritical && parsed.data.confirm !== true) {
    throw error(422, `critical key ${key} requires explicit confirm: true`);
  }

  const now = new Date();
  const [latest] = await db
    .select({ version: configRevisions.version })
    .from(configRevisions)
    .where(eq(configRevisions.config_key, key))
    .orderBy(desc(configRevisions.applied_at))
    .limit(1);

  const version = nextVersion(latest ? [latest.version] : []);
  await db.insert(configRevisions).values({
    config_key: key,
    value: parsed.data.value ?? null,
    version,
    applied_by: session.userId,
    applied_at: now,
  });

  await recordAudit({
    event_type: 'config.updated',
    user_id: session.userId,
    detail: { key, version, critical: isCritical },
  });

  return json({
    revision: {
      id: `${key}@${version}`,
      key,
      config_key: key,
      value: parsed.data.value ?? null,
      version,
      applied_by: session.userId,
      applied_at: now.toISOString(),
    },
  });
};

