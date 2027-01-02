/**
 * File: tests/queue-catalog.test.ts
 * Purpose: DB-backed queue catalog proof: ClearML sync upserts discovered
 *          queues disabled, marks missing queues STALE without deleting, rejects
 *          stale/disabled/unbound manifest queues by exact name, dedups GPU
 *          capacity by hardware UUID, and persists admin toggles/bindings with
 *          audit. Skips without PostgreSQL.
 * Backlinks: src/lib/server/queues/catalog.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import {
  authorizeQueueSelection,
  bindingAllows,
  listQueuePoliciesWithStats,
  queueState,
  syncQueueCatalog,
  updateQueuePolicy,
} from '$lib/server/queues/catalog';

const url = process.env.DATABASE_URL || 'postgresql://ventero:ventero@localhost:5432/ventero';
let client: Client | null = null;
let ready = false;
let server: Server | null = null;
let remoteQueues: Array<{ id: string; name: string }> = [];
const savedEnv: Record<string, string | undefined> = {};
const tag = `vitest-queue-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      const endpoint = (req.url ?? '').replace(/^\/+/, '');
      res.setHeader('Content-Type', 'application/json');
      if (endpoint === 'auth.login') return res.end(JSON.stringify({ token: 'stub' }));
      if (endpoint === 'queues.get_all') return res.end(JSON.stringify({ queues: remoteQueues }));
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'unknown endpoint' }));
    });
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  for (const key of ['CLEARML_API_HOST', 'CLEARML_API_ACCESS_KEY', 'CLEARML_API_SECRET_KEY']) {
    savedEnv[key] = process.env[key];
  }
  process.env.CLEARML_API_HOST = `http://127.0.0.1:${port}`;
  process.env.CLEARML_API_ACCESS_KEY = 'stub-access';
  process.env.CLEARML_API_SECRET_KEY = 'stub-secret';
  client = new Client({ connectionString: url, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    ready = true;
  } catch {
    ready = false;
  }
});

afterAll(async () => {
  if (client && ready) {
    await client.query('delete from queue_policy_revisions where queue_name like $1', [`${tag}%`]);
    await client.query('delete from queue_policies where queue_name like $1', [`${tag}%`]);
    await client.query('delete from gpu_devices where uuid like $1', [`GPU-${tag}%`]);
    await client.query('delete from workers where queue like $1', [`${tag}%`]);
    await client.query('delete from nodes where name like $1', [`${tag}%`]);
  }
  if (client) await client.end().catch(() => undefined);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (server) {
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
});

describe('queue catalog and authorization', () => {
  it('syncs ClearML queues disabled, marks removed queues STALE, never deletes', async (ctx) => {
    if (!ready || !client) return ctx.skip();
    const n1 = `${tag}-alpha`;
    const n2 = `${tag}-beta`;
    remoteQueues = [
      { id: `${tag}-id1`, name: n1 },
      { id: `${tag}-id2`, name: n2 },
    ];
    const first = await syncQueueCatalog();
    expect(first.added).toBeGreaterThanOrEqual(2);
    const rows = await client.query('select queue_name, enabled, present_in_catalog, stale_at from queue_policies where queue_name = any($1) order by queue_name', [[n1, n2]]);
    expect(rows.rows.map((r) => r.enabled)).toEqual([false, false]);
    expect(rows.rows.every((r) => r.present_in_catalog && r.stale_at === null)).toBe(true);

    remoteQueues = [{ id: `${tag}-id1`, name: n1 }];
    const second = await syncQueueCatalog();
    expect(second.marked_stale).toBeGreaterThanOrEqual(1);
    const stale = await client.query('select present_in_catalog, stale_at from queue_policies where queue_name=$1', [n2]);
    expect(stale.rows[0].present_in_catalog).toBe(false);
    expect(stale.rows[0].stale_at).toBeTruthy();
    const stillThere = await client.query('select count(*)::int as n from queue_policies where queue_name = any($1)', [[n1, n2]]);
    expect(stillThere.rows[0].n).toBe(2);
  });

  it('rejects unknown, stale, disabled and unbound queues naming the exact queue; allows bound enabled', async (ctx) => {
    if (!ready || !client) return ctx.skip();
    const queue = `${tag}-bound`;
    remoteQueues = [{ id: `${tag}-id3`, name: queue }];
    await syncQueueCatalog();
    const unknown = await authorizeQueueSelection({ queueName: `${queue}-missing`, project: 'p', roles: ['researcher'] });
    expect(unknown.allowed).toBe(false);
    expect(unknown.reason).toContain(`${queue}-missing`);
    const staleRes = await authorizeQueueSelection({ queueName: `${tag}-beta`, project: 'p', roles: ['admin'] });
    expect(staleRes.allowed).toBe(false);
    expect(staleRes.reason).toContain(`${tag}-beta`);
    expect(staleRes.reason).toContain('STALE');
    const disabled = await authorizeQueueSelection({ queueName: queue, project: 'p', roles: ['admin'] });
    expect(disabled.allowed).toBe(false);
    expect(disabled.reason).toContain(queue);
    expect(disabled.reason).toContain('DISABLED');
    await updateQueuePolicy({
      queueName: queue,
      actor: 'admin-test',
      enabled: true,
      bindings: [{ project: 'project-x', roles: ['researcher'] }],
    });
    const allowed = await authorizeQueueSelection({ queueName: queue, project: 'project-x', roles: ['researcher'] });
    expect(allowed.allowed).toBe(true);
    expect(queueState(allowed.policy!)).toBe('CONNECTED');
    const wrongRole = await authorizeQueueSelection({ queueName: queue, project: 'project-x', roles: ['reviewer'] });
    expect(wrongRole.allowed).toBe(false);
    expect(wrongRole.reason).toContain(queue);
    expect(bindingAllows(allowed.policy!, 'project-x', ['admin'])).toBe(false);
  });

  it('dedups GPU capacity by hardware UUID across multiple workers in a queue', async (ctx) => {
    if (!ready || !client) return ctx.skip();
    const queue = `${tag}-gpu`;
    const nodeId = randomUUID();
    await client.query(
      `insert into nodes (id, name, state) values ($1,$2,'APPROVED')`,
      [nodeId, `${tag}-node`],
    );
    const gpuUuid = `GPU-${tag}-sole`;
    await client.query(
      `insert into gpu_devices (node_id, uuid, model, memory_mb) values ($1,$2,'RTX 4090',24576)`,
      [nodeId, gpuUuid],
    );
    await client.query(
      `insert into workers (name, discord_role_id, capability, trust_profile, queue, israfel, gpu_type, gpu_memory_gb, supports_bf16, state, clearml_id, node_id)
       values ($1,'sim','{}','TRUSTED_SMOKE',$3,true,'RTX 4090',24,true,'AVAILABLE',$4,$5),
              ($2,'sim','{}','TRUSTED_SMOKE',$3,true,'RTX 4090',24,true,'AVAILABLE',$6,$5)`,
      [`${tag}-w1`, `${tag}-w2`, queue, `${tag}-c1`, nodeId, `${tag}-c2`],
    );
    remoteQueues = [{ id: `${tag}-id4`, name: queue }];
    await syncQueueCatalog();
    await updateQueuePolicy({
      queueName: queue,
      actor: 'admin-test',
      enabled: true,
      bindings: [{ project: 'project-x', roles: ['researcher'] }],
    });
    const items = await listQueuePoliciesWithStats({ project: 'project-x', roles: ['researcher'] });
    const item = items.find((entry) => entry.queue_name === queue);
    expect(item).toBeTruthy();
    expect(item!.workers_total).toBe(2);
    expect(item!.workers_available).toBe(2);
    expect(item!.gpu_devices).toBe(1);
    expect(item!.gpu_total_gb).toBe(24);
    expect(item!.state).toBe('CONNECTED');
  });
});
