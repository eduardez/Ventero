/**
 * File: tests/workers-reconcile.test.ts
 * Purpose: Regression checks for the node/worker/GPU identity separation —
 *          re-enrollment binds one physical node, ClearML discovery is
 *          idempotent by clearml_id, unlinked ClearML workers never count as
 *          approved capacity, and VRAM is counted once per GPU uuid.
 * Backlinks: src/lib/server/workers/reconcile.ts, src/lib/server/workers/inventory.ts,
 *            tests/helpers/testdb.ts
 * Last: 2027-01-02
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectTestDb } from './helpers/testdb'; // MUST stay first: pins DATABASE_URL
import type { Client } from 'pg';
import { eq, inArray } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { nodes, gpuDevices, workers } from '$lib/db/schema';
import {
  approvedCapacity,
  bindEnrollmentNode,
  registerNode,
  linkWorkerToNode,
  adoptClearmlWorker,
  upsertGpuDevice,
  listUnlinkedWorkers,
} from '$lib/server/workers/reconcile';
import { syncClearmlWorkers } from '$lib/server/workers/inventory';

let client: Client;

beforeAll(async () => {
  client = await connectTestDb();
});

afterAll(async () => {
  if (client) await client.end().catch(() => {});
});

const tag = () => `vitest-reconcile-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

async function insertWorker(name: string, extra: Record<string, unknown> = {}) {
  const [row] = await db
    .insert(workers)
    .values({
      name,
      discord_role_id: `test:${name}`,
      capability: [],
      trust_profile: 'TRUSTED_SMOKE',
      queue: 'community',
      gpu_type: 'nvidia',
      gpu_memory_gb: 4,
      state: 'APPROVED',
      ...extra,
    })
    .returning();
  return row;
}

async function deleteNode(name: string) {
  const rows = await db.select({ id: nodes.id }).from(nodes).where(eq(nodes.name, name));
  const ids = rows.map((r) => r.id);
  if (ids.length) await db.delete(gpuDevices).where(inArray(gpuDevices.node_id, ids));
  await db.delete(nodes).where(eq(nodes.name, name));
}

describe('node identity reconciliation', () => {
  it('re-enrolls the same hostname into one node with two bound workers', async () => {
    const host = `vitest-reconcile-host-${tag()}`;
    const w1 = await insertWorker(`${host}-aaa`);
    const w2 = await insertWorker(`${host}-bbb`);
    try {
      await db.transaction(async (tx) => {
        const first = await bindEnrollmentNode(tx, { workerId: w1.id, hostname: host });
        const second = await bindEnrollmentNode(tx, { workerId: w2.id, hostname: host });
        expect(second.nodeId).toBe(first.nodeId);
      });
      const nodeRows = await db.select().from(nodes).where(eq(nodes.name, host));
      expect(nodeRows).toHaveLength(1);
      const bound = await db
        .select({ id: workers.id, node_id: workers.node_id })
        .from(workers)
        .where(inArray(workers.id, [w1.id, w2.id]));
      expect(bound.every((w) => w.node_id === nodeRows[0].id)).toBe(true);
    } finally {
      await client.query(`delete from workers where id = any($1::uuid[])`, [[w1.id, w2.id]]);
      await deleteNode(host);
    }
  });

  it('ClearML discovery is idempotent by clearml_id and never matches by name', async () => {
    const remoteId = `${tag()}:gpu0`;
    const collidingName = `${tag()}:gpu1`;
    const now = new Date();
    const local = await insertWorker(collidingName, { clearml_id: null });
    try {
      await syncClearmlWorkers(
        [
          { id: remoteId, name: remoteId, status: 'online', queues: ['gpu-test'], last_report_time: now.toISOString() },
          // A remote agent whose *name* equals a local worker's name must not
          // link or mutate that local worker.
          { id: `${remoteId}-other`, name: collidingName, status: 'online', queues: ['gpu-test'], last_report_time: now.toISOString() },
        ],
        now
      );
      const first = await syncClearmlWorkers(
        [{ id: remoteId, name: remoteId, status: 'online', queues: ['gpu-test'], last_report_time: now.toISOString() }],
        now
      );
      expect(first.inserted).toBe(0);

      const rows = await client.query(
        `select name, node_id, trust_profile, state, policy from workers where clearml_id = $1`,
        [remoteId]
      );
      expect(rows.rowCount).toBe(1);
      expect(rows.rows[0]).toMatchObject({
        node_id: null,
        trust_profile: 'QUARANTINED',
        policy: { unlinked: true },
      });

      const localAfter = await db
        .select({ clearml_id: workers.clearml_id, node_id: workers.node_id, state: workers.state })
        .from(workers)
        .where(eq(workers.id, local.id));
      expect(localAfter[0]).toEqual({ clearml_id: null, node_id: null, state: 'APPROVED' });

      const count = await client.query(
        `select count(*)::int as n from workers where clearml_id = $1`,
        [remoteId]
      );
      expect(count.rows[0].n).toBe(1);
    } finally {
      await client.query(`delete from workers where clearml_id in ($1, $2)`, [remoteId, `${remoteId}-other`]);
      await client.query(`delete from workers where id = $1`, [local.id]);
    }
  });

  it('unlinked ClearML workers never contribute to approved capacity', async () => {
    const host = `vitest-reconcile-unlinked-${tag()}`;
    const remote = `${tag()}:gpu0`;
    const roomyUnlinked = await insertWorker(`${tag()}:gpu-big`, {
      clearml_id: `${tag()}:clearml-big`,
      state: 'AVAILABLE',
      trust_profile: 'REVIEWED_RESEARCH',
      gpu_memory_gb: 80,
      policy: { unlinked: true },
    });
    let nodeId: string | undefined;
    try {
      const before = await approvedCapacity();
      const node = await registerNode(host);
      nodeId = node.id;
      expect(node.state).toBe('APPROVED');
      await upsertGpuDevice(node.id, { uuid: `GPU-${tag()}`, model: 'RTX 4090', memory_mb: 24_576 });
      await syncClearmlWorkers([
        { id: remote, name: remote, status: 'online', queues: ['gpu-test'], last_report_time: new Date().toISOString() },
      ]);

      const unlinked = await listUnlinkedWorkers();
      expect(unlinked.some((w) => w.clearml_id === remote && w.node_id === null)).toBe(true);
      expect(unlinked.some((w) => w.id === roomyUnlinked.id)).toBe(true);

      const after = await approvedCapacity();
      expect(after.total_mb - before.total_mb).toBe(24_576);
    } finally {
      await client.query(`delete from workers where clearml_id = $1`, [remote]);
      await client.query(`delete from workers where id = $1`, [roomyUnlinked.id]);
      if (nodeId) await db.delete(gpuDevices).where(eq(gpuDevices.node_id, nodeId));
      await deleteNode(host);
    }
  });

  it('same GPU uuid reported by two nodes is counted once; multi-GPU node sums devices once', async () => {
    const hostA = `vitest-reconcile-a-${tag()}`;
    const hostB = `vitest-reconcile-b-${tag()}`;
    const sharedUuid = `GPU-shared-${tag()}`;
    const secondUuid = `GPU-second-${tag()}`;
    const before = await approvedCapacity();
    try {
      const nA = await registerNode(hostA);
      const nB = await registerNode(hostB);

      await upsertGpuDevice(nA.id, { uuid: sharedUuid, model: 'RTX 4090', memory_mb: 24_576 });
      await upsertGpuDevice(nA.id, { uuid: secondUuid, model: 'RTX 4090', memory_mb: 24_576 });
      // Same physical GPU reported again under another ClearML worker node.
      await upsertGpuDevice(nB.id, { uuid: sharedUuid, model: 'RTX 4090', memory_mb: 24_576 });

      const rows = await db.select().from(gpuDevices).where(eq(gpuDevices.uuid, sharedUuid));
      expect(rows).toHaveLength(1);
      expect(rows[0].node_id).toBe(nB.id);

      const after = await approvedCapacity();
      // Only two physical devices exist (shared + second):
      // nA keeps secondUuid (24576), nB owns sharedUuid (24576).
      expect(after.total_mb - before.total_mb).toBe(49_152);
      expect(after.devices - before.devices).toBe(2);
    } finally {
      await client.query(`delete from gpu_devices where uuid in ($1, $2)`, [sharedUuid, secondUuid]);
      await deleteNode(hostA);
      await deleteNode(hostB);
    }
  });

  it('explicit mapping links/unlinks workers', async () => {
    const host = `vitest-reconcile-map-${tag()}`;
    const remote = `${tag()}:gpu0`;
    let nodeId: string | undefined;
    try {
      const node = await registerNode(host);
      nodeId = node.id;
      await syncClearmlWorkers([
        { id: remote, name: remote, status: 'online', queues: ['gpu-test'], last_report_time: new Date().toISOString() },
      ]);
      const [row] = await db
        .select({ id: workers.id })
        .from(workers)
        .where(eq(workers.clearml_id, remote));
      expect(row).toBeTruthy();

      const linked = await linkWorkerToNode(row.id, node.id);
      expect(linked.node_id).toBe(node.id);
      expect((linked.policy as Record<string, unknown>).unlinked).toBeUndefined();

      const unlinked = await adoptClearmlWorker(row.id, null);
      expect(unlinked.node_id).toBeNull();
      expect((unlinked.policy as Record<string, unknown>).unlinked).toBe(true);

      const adopted = await adoptClearmlWorker(row.id, node.id);
      expect(adopted.node_id).toBe(node.id);
      expect((adopted.policy as Record<string, unknown>).unlinked).toBeUndefined();
    } finally {
      await client.query(`delete from workers where clearml_id = $1`, [remote]);
      if (nodeId) await db.delete(gpuDevices).where(eq(gpuDevices.node_id, nodeId));
      await deleteNode(host);
    }
  });
});
