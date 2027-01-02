/**
 * File: src/routes/api/v1/nodes/+server.ts
 * Purpose: Node inventory for the Nodes dashboard — Maritornes enrollment state,
 *          local_state, last heartbeat and certificate/revocation summary.
 *          Missing data is returned as null ("unknown" in the UI), never invented.
 * Backlinks: src/lib/db/schema.ts, src/routes/(dashboard)/nodes/+page.svelte
 * Last: 2025-12-31
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { desc } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { nodeCredentials, workers } from '$lib/db/schema';
import { requireCap } from '$lib/server/jobs/service';
import type { WorkerState } from '$lib/schemas/domain';

export const GET: RequestHandler = async (event) => {
  requireCap(event, 'workers:read');
  const [rows, creds] = await Promise.all([
    db.select().from(workers).orderBy(workers.name),
    db.select().from(nodeCredentials).orderBy(desc(nodeCredentials.created_at)),
  ]);

  const credByWorker = new Map<string, typeof creds>();
  for (const c of creds) {
    const list = credByWorker.get(c.worker_id) ?? [];
    list.push(c);
    credByWorker.set(c.worker_id, list);
  }

  const nodes = rows.map((w) => {
    const workerCreds = credByWorker.get(w.id) ?? [];
    const active = workerCreds.find((c) => c.key_fingerprint && !c.revoked_at && !c.superseded_at) ?? null;
    const state = w.state as WorkerState;
    return {
      id: w.id,
      name: w.name,
      state: w.state,
      local_state: w.local_state ?? null,
      enrolled_at: w.enrolled_at ? w.enrolled_at.toISOString() : null,
      last_heartbeat_at: w.last_heartbeat_at ? w.last_heartbeat_at.toISOString() : null,
      owner_discord_user_id: w.owner_discord_user_id ?? null,
      policy: w.policy ?? {},
      gpu_type: w.gpu_type,
      gpu_memory_gb: w.gpu_memory_gb,
      trust_profile: w.trust_profile,
      schedulable: state === 'AVAILABLE',
      certificate: active
        ? {
            fingerprint: active.key_fingerprint ?? active.cert_fingerprint,
            expires_at: (active.expires_at ?? active.created_at).toISOString(),
            revoked_at: null,
            status: 'valid',
          }
        : workerCreds.length > 0
          ? {
              fingerprint: workerCreds[0].key_fingerprint ?? workerCreds[0].cert_fingerprint,
              expires_at: (workerCreds[0].expires_at ?? workerCreds[0].created_at).toISOString(),
              revoked_at: workerCreds[0].revoked_at ? workerCreds[0].revoked_at.toISOString() : null,
              status: workerCreds[0].revoked_at ? 'revoked' : 'expired',
            }
          : null,
      credential_count: workerCreds.length,
    };
  });

  return json({ nodes });
};
