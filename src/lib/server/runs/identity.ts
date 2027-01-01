/**
 * File: src/lib/server/runs/identity.ts
 * Purpose: Display ID allocation (`V-1042`) and opaque run IDs.
 * Backlinks: src/lib/server/runs/service.ts
 * Last: 2027-01-01
 */

import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db } from '$lib/server/db';

export async function nextRunDisplayId(): Promise<string> {
  const result = await db.execute(sql`select nextval('run_display_seq')::int as value`);
  const row = (result as unknown as { rows?: Array<{ value: number }> }).rows?.[0] ?? (result as unknown as Array<{ value: number }>)[0];
  return `V-${Number(row?.value ?? Date.now() % 100000)}`;
}

export function newRunId(): string {
  return randomBytes(16).toString('hex');
}
