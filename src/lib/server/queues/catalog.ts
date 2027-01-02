/**
 * File: src/lib/server/queues/catalog.ts
 * Purpose: ClearML queue catalog (READ-ONLY toward ClearML; discovery via
 *          queues.get_all only), STALE marking, policy sync and admission
 *          authorization. Ventero never creates or deletes ClearML queues.
 * Backlinks: src/lib/server/clearml/queues.ts, src/lib/db/schema.ts,
 *            src/lib/server/runs/service.ts, src/routes/api/v1/queues/**
 */

import { and, eq, inArray } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { gpuDevices, nodes, queuePolicies, queuePolicyRevisions, workers } from '$lib/db/schema';
import { NODE_APPROVED_STATES } from '$lib/server/workers/reconcile';
import { getClearMLClient, getClearMLConfig, type ClearMLClient } from '$lib/server/clearml/client';
import { getQueueTaskCounts, listQueues } from '$lib/server/clearml/queues';
import type { Role } from '$lib/schemas/domain';
import { z } from 'zod';

export const QUEUE_ROLES = ['admin', 'reviewer', 'researcher'] as const;

export const queueBindingSchema = z.object({
  project: z.string().trim().min(1).max(128),
  roles: z.array(z.enum(QUEUE_ROLES)).min(1),
});
export type QueueBinding = z.infer<typeof queueBindingSchema>;

export const projectBindingsSchema = z.array(queueBindingSchema).max(64);
export const hardwareRequirementsSchema = z.record(z.string(), z.unknown());

export type QueuePolicyRow = typeof queuePolicies.$inferSelect;
export type QueueOperationalState = 'CONNECTED' | 'STALE' | 'DISABLED';

export function queueState(policy: Pick<QueuePolicyRow, 'enabled' | 'present_in_catalog'>): QueueOperationalState {
  if (!policy.enabled) return 'DISABLED';
  if (!policy.present_in_catalog) return 'STALE';
  return 'CONNECTED';
}

export interface QueueCatalogSyncSummary {
  seen: number;
  added: number;
  refreshed: number;
  marked_stale: number;
}

/**
 * Sync the DB catalog from ClearML `queues.get_all`. New queues are inserted
 * disabled (never auto-enabled, never created in ClearML); missing rows are
 * marked STALE and never deleted. Existing descriptions/bindings/enabled flags
 * are preserved.
 */
export async function syncQueueCatalog(
  client?: ClearMLClient,
  now: Date = new Date(),
): Promise<QueueCatalogSyncSummary> {
  const remote = await listQueues(client ?? getClearMLClient());
  const existing = await db.select().from(queuePolicies);
  const byName = new Map(existing.map((row) => [row.queue_name, row]));
  const remoteNames = new Set(remote.map((q) => q.name));
  let added = 0;
  let refreshed = 0;
  for (const q of remote) {
    const current = byName.get(q.name);
    if (!current) {
      await db
        .insert(queuePolicies)
        .values({
          queue_name: q.name,
          clearml_queue_id: q.id,
          enabled: false,
          description: '',
          hardware_requirements: {},
          project_bindings: [],
          present_in_catalog: true,
          stale_at: null,
          last_synced_at: now,
          created_by: 'catalog.sync',
          updated_by: 'catalog.sync',
          created_at: now,
          updated_at: now,
        })
        .onConflictDoNothing();
      added += 1;
    } else {
      await db
        .update(queuePolicies)
        .set({
          clearml_queue_id: q.id,
          present_in_catalog: true,
          stale_at: null,
          last_synced_at: now,
          updated_at: now,
        })
        .where(eq(queuePolicies.id, current.id));
      refreshed += 1;
    }
  }
  let markedStale = 0;
  for (const row of existing) {
    if (remoteNames.has(row.queue_name)) continue;
    await db
      .update(queuePolicies)
      .set({
        present_in_catalog: false,
        stale_at: row.stale_at ?? now,
        last_synced_at: now,
        updated_at: now,
      })
      .where(and(eq(queuePolicies.id, row.id), eq(queuePolicies.present_in_catalog, true)));
    if (row.present_in_catalog) markedStale += 1;
  }
  return { seen: remote.length, added, refreshed, marked_stale: markedStale };
}

export interface QueueAuthorizationResult {
  allowed: boolean;
  policy: QueuePolicyRow | null;
  reason: string | null;
  state: QueueOperationalState | 'UNKNOWN';
}

/** Role/binding match: a binding entry for the project includes a requester role. */
export function bindingAllows(
  policy: Pick<QueuePolicyRow, 'project_bindings'>,
  project: string,
  roles: readonly Role[],
): boolean {
  const parsed = projectBindingsSchema.safeParse(policy.project_bindings);
  if (!parsed.success) return false;
  return parsed.data.some(
    (binding) => binding.project === project && binding.roles.some((role) => roles.includes(role)),
  );
}

/**
 * Exact-name admission authorization. Rejections always name the exact
 * requested queue and never suggest or substitute another queue.
 */
export async function authorizeQueueSelection(input: {
  queueName: string;
  project: string;
  roles: readonly Role[];
}): Promise<QueueAuthorizationResult> {
  const queueName = input.queueName;
  const [policy] = await db
    .select()
    .from(queuePolicies)
    .where(eq(queuePolicies.queue_name, queueName))
    .limit(1);
  if (!policy) {
    return {
      allowed: false,
      policy: null,
      state: 'UNKNOWN',
      reason: `Requested queue \`${queueName}\` is not in the authorized queue catalog.`,
    };
  }
  const state = queueState(policy);
  if (!policy.present_in_catalog) {
    return {
      allowed: false,
      policy,
      state,
      reason: `Requested queue \`${queueName}\` is STALE (missing from the ClearML catalog).`,
    };
  }
  if (!policy.enabled) {
    return {
      allowed: false,
      policy,
      state,
      reason: `Requested queue \`${queueName}\` is DISABLED.`,
    };
  }
  if (!bindingAllows(policy, input.project, input.roles)) {
    return {
      allowed: false,
      policy,
      state,
      reason: `Requested queue \`${queueName}\` is not bound to project ${input.project} for your role.`,
    };
  }
  return { allowed: true, policy, state, reason: null };
}

export interface QueuePolicyListItem {
  queue_name: string;
  clearml_queue_id: string | null;
  enabled: boolean;
  description: string;
  hardware_requirements: Record<string, unknown>;
  project_bindings: QueueBinding[];
  present_in_catalog: boolean;
  stale_at: string | null;
  last_synced_at: string | null;
  state: QueueOperationalState;
  workers_total: number;
  workers_available: number;
  gpu_devices: number;
  gpu_total_gb: number;
}

export function normalizeBindings(value: unknown): QueueBinding[] {
  const parsed = projectBindingsSchema.safeParse(value);
  return parsed.success ? parsed.data : [];
}

/** Per-queue worker stats + GPU dedup by hardware UUID (approved nodes only). */
export async function listQueuePoliciesWithStats(
  filter?: { project?: string; roles?: readonly Role[] },
): Promise<QueuePolicyListItem[]> {
  const rows = await db.select().from(queuePolicies);
  const names = rows.map((row) => row.queue_name);
  const workerRows = names.length
    ? await db
        .select({
          queue: workers.queue,
          state: workers.state,
          trust_profile: workers.trust_profile,
          node_id: workers.node_id,
        })
        .from(workers)
        .where(inArray(workers.queue, names))
    : [];
  // Approved physical GPU inventory: one row per hardware UUID across all
  // approved nodes, so a GPU bound to several workers/queues counts once.
  const deviceRows = names.length
    ? await db
        .select({
          node_id: gpuDevices.node_id,
          uuid: gpuDevices.uuid,
          memory_mb: gpuDevices.memory_mb,
        })
        .from(gpuDevices)
        .innerJoin(nodes, eq(gpuDevices.node_id, nodes.id))
        .where(inArray(nodes.state, [...NODE_APPROVED_STATES]))
    : [];
  const devicesByNode = new Map<string, Map<string, number>>();
  for (const device of deviceRows) {
    if (!device.uuid) continue;
    const map = devicesByNode.get(device.node_id) ?? new Map<string, number>();
    map.set(device.uuid, Math.max(map.get(device.uuid) ?? 0, device.memory_mb));
    devicesByNode.set(device.node_id, map);
  }
  const items: QueuePolicyListItem[] = [];
  for (const row of rows) {
    const bindings = normalizeBindings(row.project_bindings);
    if (filter?.project !== undefined) {
      if (!filter.roles || !bindingAllows(row, filter.project, filter.roles)) continue;
    }
    const members = workerRows.filter((w) => w.queue === row.queue_name);
    const devices = new Map<string, number>();
    for (const member of members) {
      if (member.trust_profile === 'QUARANTINED' || !member.node_id) continue;
      const nodeDevices = devicesByNode.get(member.node_id);
      if (!nodeDevices) continue;
      for (const [uuid, memoryMb] of nodeDevices) {
        // Dedup by hardware UUID: a GPU reported by multiple workers in the
        // same queue is counted once; max preserves the larger reading.
        devices.set(uuid, Math.max(devices.get(uuid) ?? 0, memoryMb));
      }
    }
    let gpuTotalMb = 0;
    for (const vram of devices.values()) gpuTotalMb += vram;
    items.push({
      queue_name: row.queue_name,
      clearml_queue_id: row.clearml_queue_id,
      enabled: row.enabled,
      description: row.description,
      hardware_requirements: (row.hardware_requirements ?? {}) as Record<string, unknown>,
      project_bindings: bindings,
      present_in_catalog: row.present_in_catalog,
      stale_at: row.stale_at ? row.stale_at.toISOString() : null,
      last_synced_at: row.last_synced_at ? row.last_synced_at.toISOString() : null,
      state: queueState(row),
      workers_total: members.length,
      workers_available: members.filter((w) => w.state === 'AVAILABLE' && w.trust_profile !== 'QUARANTINED').length,
      gpu_devices: devices.size,
      gpu_total_gb: gpuTotalMb / 1024,
    });
  }
  return items.sort((a, b) => a.queue_name.localeCompare(b.queue_name));
}

/** Admin metadata update (enable/disable, description, hardware requirements, bindings). */
export async function updateQueuePolicy(input: {
  queueName: string;
  actor: string;
  enabled?: boolean;
  description?: string;
  hardwareRequirements?: Record<string, unknown>;
  bindings?: QueueBinding[];
  now?: Date;
}): Promise<QueuePolicyRow> {
  const now = input.now ?? new Date();
  const [existing] = await db
    .select()
    .from(queuePolicies)
    .where(eq(queuePolicies.queue_name, input.queueName))
    .limit(1);
  if (!existing) throw new Error(`unknown queue policy: ${input.queueName}`);
  const changed: Record<string, unknown> = {};
  if (input.enabled !== undefined && input.enabled !== existing.enabled) changed.enabled = input.enabled;
  if (input.description !== undefined && input.description !== existing.description) changed.description = input.description;
  if (input.hardwareRequirements !== undefined) changed.hardware_requirements = input.hardwareRequirements;
  if (input.bindings !== undefined) changed.project_bindings = input.bindings;
  const changeTypes: string[] = [];
  if (changed.enabled !== undefined) changeTypes.push(input.enabled ? 'enabled' : 'disabled');
  if (changed.description !== undefined) changeTypes.push('description');
  if (changed.hardware_requirements !== undefined) changeTypes.push('hardware_requirements');
  if (changed.project_bindings !== undefined) changeTypes.push('bindings');
  if (!changeTypes.length) return existing;
  const [updated] = await db
    .update(queuePolicies)
    .set({ ...changed, updated_by: input.actor, updated_at: now })
    .where(eq(queuePolicies.id, existing.id))
    .returning();
  for (const changeType of changeTypes) {
    await db.insert(queuePolicyRevisions).values({
      queue_name: input.queueName,
      change_type: changeType,
      changed_by: input.actor,
      summary: {
        ...(changed.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(changed.project_bindings !== undefined ? { bindings: input.bindings } : {}),
      },
      created_at: now,
    });
  }
  return updated;
}

/** Best-effort ClearML pending counts by queue name; null when unavailable. */
export async function queueTaskCountsByName(): Promise<Record<string, number> | null> {
  try {
    getClearMLConfig();
    const client = getClearMLClient();
    const queues = await listQueues(client);
    const counts = await getQueueTaskCounts(queues.map((q) => q.id), client);
    const named: Record<string, number> = {};
    for (const q of queues) {
      if (typeof counts[q.id] === 'number') named[q.name] = counts[q.id];
    }
    return named;
  } catch {
    return null;
  }
}
