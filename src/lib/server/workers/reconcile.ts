/**
 * File: src/lib/server/workers/reconcile.ts
 * Purpose: Separate the physical node identity model from ClearML agents.
 *          A node (hostname) owns GPU devices (UUID-keyed VRAM); a worker is a
 *          ClearML agent bound to a node through workers.node_id. ClearML-only
 *          workers are unlinked resources until an admin adopts them, and
 *          approved community capacity is derived from gpu_devices of approved
 *          nodes — never from workers.gpu_memory_gb.
 * Backlinks: src/lib/db/schema.ts, src/lib/server/workers/inventory.ts,
 *            scripts/audit-nodes.mjs, src/lib/server/nodes/service.ts (caller
 *            of bindEnrollmentNode once wired)
 * Last: 2027-01-02
 */

import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, type DbTransaction } from '$lib/server/db';
import { gpuDevices, nodes, workers } from '$lib/db/schema';

/** Node states eligible for community capacity and enrollment binding. */
export const NODE_APPROVED_STATES = ['APPROVED', 'ENROLLED'] as const;

export type NodeRow = typeof nodes.$inferSelect;
export type GpuDeviceRow = typeof gpuDevices.$inferSelect;
export type WorkerRow = typeof workers.$inferSelect;

/** Open drizzle transaction (approveEnrollment passes its tx). */
type Executor = DbTransaction;

const HOSTNAME_RE = /^[A-Za-z0-9][A-Za-z0-9.:_-]{0,252}$/;

function assertNodeName(name: string): string {
  const trimmed = name.trim();
  if (!HOSTNAME_RE.test(trimmed)) throw new Error(`invalid node name: ${name}`);
  return trimmed;
}

/**
 * Register a physical node by hostname (admin action). Idempotent: an existing
 * node keeps its state; a new node starts APPROVED.
 */
export async function registerNode(name: string): Promise<NodeRow> {
  const clean = assertNodeName(name);
  const inserted = await db
    .insert(nodes)
    .values({ name: clean, state: 'APPROVED' })
    .onConflictDoNothing()
    .returning();
  if (inserted[0]) return inserted[0];
  const [existing] = await db.select().from(nodes).where(eq(nodes.name, clean)).limit(1);
  if (!existing) throw new Error(`node not found after upsert: ${clean}`);
  return existing;
}

/**
 * Enrollment idempotency binding: create or reuse the physical node for an
 * enrollment hostname and bind the newly approved worker to it. An existing
 * APPROVED/ENROLLED node with the same name is reused; a PENDING node is
 * promoted to APPROVED. Call inside the approveEnrollment transaction.
 */
export async function bindEnrollmentNode(
  executor: Executor,
  args: { workerId: string; hostname: string },
  now: Date = new Date(),
): Promise<{ nodeId: string; created: boolean }> {
  const hostname = assertNodeName(args.hostname);
  const [approved] = await executor
    .select()
    .from(nodes)
    .where(and(eq(nodes.name, hostname), inArray(nodes.state, [...NODE_APPROVED_STATES])))
    .limit(1);

  let node = approved;
  let created = false;
  if (!node) {
    const [upserted] = await executor
      .insert(nodes)
      .values({ name: hostname, state: 'APPROVED' })
      .onConflictDoUpdate({
        target: nodes.name,
        set: { state: 'APPROVED', updated_at: now },
      })
      .returning();
    node = upserted;
    created = true;
  }
  if (!node) throw new Error(`node not found after upsert: ${hostname}`);

  const updated = await executor
    .update(workers)
    .set({ node_id: node.id, updated_at: now })
    .where(eq(workers.id, args.workerId))
    .returning({ id: workers.id });
  if (!updated[0]) throw new Error(`worker not found: ${args.workerId}`);

  return { nodeId: node.id, created };
}

/** Explicit admin mapping: bind a worker to an existing node, clearing unlinked. */
export async function linkWorkerToNode(workerId: string, nodeId: string): Promise<WorkerRow> {
  const [node] = await db.select({ id: nodes.id }).from(nodes).where(eq(nodes.id, nodeId)).limit(1);
  if (!node) throw new Error(`node not found: ${nodeId}`);
  const [updated] = await db
    .update(workers)
    .set({
      node_id: node.id,
      policy: sql`(${workers.policy} - 'unlinked')`,
      updated_at: new Date(),
    })
    .where(eq(workers.id, workerId))
    .returning();
  if (!updated) throw new Error(`worker not found: ${workerId}`);
  return updated;
}

/**
 * Adopt (or explicitly leave unlinked) a ClearML worker. Requires a
 * clearml_id; nodeId=null marks the worker as an unlinked resource.
 */
export async function adoptClearmlWorker(
  workerId: string,
  nodeId: string | null,
): Promise<WorkerRow> {
  const [worker] = await db
    .select({ id: workers.id, clearml_id: workers.clearml_id })
    .from(workers)
    .where(eq(workers.id, workerId))
    .limit(1);
  if (!worker) throw new Error(`worker not found: ${workerId}`);
  if (!worker.clearml_id) throw new Error(`worker is not a ClearML worker: ${workerId}`);
  if (nodeId) {
    const [node] = await db.select({ id: nodes.id }).from(nodes).where(eq(nodes.id, nodeId)).limit(1);
    if (!node) throw new Error(`node not found: ${nodeId}`);
  }
  const [updated] = await db
    .update(workers)
    .set({
      node_id: nodeId,
      policy: nodeId
        ? sql`(${workers.policy} - 'unlinked')`
        : sql`jsonb_set(${workers.policy}, '{unlinked}', 'true'::jsonb)`,
      updated_at: new Date(),
    })
    .where(eq(workers.id, workerId))
    .returning();
  if (!updated) throw new Error(`worker not found: ${workerId}`);
  return updated;
}

/** Unlinked resource: CLEARML agent with no bound physical node. */
export function isUnlinkedWorker(worker: {
  clearml_id: string | null;
  node_id: string | null;
  policy?: unknown;
}): boolean {
  if (worker.node_id) return false;
  const policy = (worker.policy ?? {}) as Record<string, unknown>;
  return policy.unlinked === true || Boolean(worker.clearml_id);
}

/** List ClearML workers that are not bound to any physical node. */
export async function listUnlinkedWorkers(): Promise<
  Array<Pick<WorkerRow, 'id' | 'name' | 'clearml_id' | 'state' | 'trust_profile' | 'queue' | 'node_id'>>
> {
  return db
    .select({
      id: workers.id,
      name: workers.name,
      clearml_id: workers.clearml_id,
      state: workers.state,
      trust_profile: workers.trust_profile,
      queue: workers.queue,
      node_id: workers.node_id,
    })
    .from(workers)
    .where(and(sql`${workers.clearml_id} is not null`, sql`${workers.node_id} is null`));
}

/**
 * Record a physical GPU once per hardware UUID (upsert). Re-reporting the same
 * uuid from another ClearML worker moves/refreshes the same device row instead
 * of creating a duplicate or double-counting VRAM.
 */
export async function upsertGpuDevice(
  nodeId: string,
  device: { uuid: string; model?: string; memory_mb: number; state?: string },
  now: Date = new Date(),
): Promise<GpuDeviceRow> {
  if (!device.uuid?.trim()) throw new Error('gpu device uuid is required');
  const [node] = await db.select({ id: nodes.id }).from(nodes).where(eq(nodes.id, nodeId)).limit(1);
  if (!node) throw new Error(`node not found: ${nodeId}`);
  const [row] = await db
    .insert(gpuDevices)
    .values({
      node_id: nodeId,
      uuid: device.uuid.trim(),
      model: device.model ?? 'unknown',
      memory_mb: device.memory_mb,
      state: device.state ?? 'PRESENT',
      discovered_at: now,
    })
    .onConflictDoUpdate({
      target: gpuDevices.uuid,
      set: {
        node_id: nodeId,
        model: device.model ?? 'unknown',
        memory_mb: device.memory_mb,
        state: device.state ?? 'PRESENT',
        discovered_at: now,
      },
    })
    .returning();
  return row;
}

export interface ApprovedCapacity {
  total_mb: number;
  total_gb: number;
  devices: number;
  nodes: number;
}

/**
 * Approved community capacity: sum of gpu_devices.memory_mb for devices of
 * APPROVED/ENROLLED nodes, deduplicated by hardware UUID. Workers (linked or
 * unlinked) and workers.gpu_memory_gb never contribute.
 */
export async function approvedCapacity(): Promise<ApprovedCapacity> {
  const rows = await db
    .select({
      node_id: gpuDevices.node_id,
      uuid: gpuDevices.uuid,
      memory_mb: gpuDevices.memory_mb,
    })
    .from(gpuDevices)
    .innerJoin(nodes, eq(gpuDevices.node_id, nodes.id))
    .where(inArray(nodes.state, [...NODE_APPROVED_STATES]));

  const seen = new Set<string>();
  const nodeIds = new Set<string>();
  let total_mb = 0;
  let devices = 0;
  for (const row of rows) {
    if (row.uuid) {
      if (seen.has(row.uuid)) continue;
      seen.add(row.uuid);
    }
    total_mb += row.memory_mb;
    devices += 1;
    nodeIds.add(row.node_id);
  }
  return { total_mb, total_gb: total_mb / 1024, devices, nodes: nodeIds.size };
}
