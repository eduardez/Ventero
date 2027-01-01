/**
 * File: src/lib/server/attempts/service.ts
 * Purpose: Read-only attempt lookup for the calling node. Ventero no longer
 *          offers, claims, starts or leases work to nodes: ClearML schedules
 *          and assigns each task. Historic attempt rows remain queryable for
 *          legacy telemetry uploads scoped by mTLS worker identity.
 * Backlinks: src/routes/api/v1/attempts/[id]/events/**, src/routes/api/v1/attempts/[id]/artifacts/**
 * Last: 2027-01-01
 */

import { error } from "@sveltejs/kit";
import { and, eq } from "drizzle-orm";
import { db } from "$lib/server/db";
import { jobAttempts } from "$lib/db/schema";

/** Look up an attempt scoped to the calling worker (never another node's rows). */
export async function attemptForWorker(workerId: string, attemptId: string) {
  const [row] = await db
    .select()
    .from(jobAttempts)
    .where(
      and(
        eq(jobAttempts.attempt_id, attemptId),
        eq(jobAttempts.worker_id, workerId),
      ),
    )
    .limit(1);
  if (!row) throw error(404, "attempt not found for this node");
  return row;
}
