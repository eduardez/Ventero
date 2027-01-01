/**
 * File: tests/node-db-flow.test.ts
 * Purpose: DB-backed (local test Postgres) enrollment → approval → CSR cert →
 *          heartbeat → inventory → reconcile → revocation 403-401 proof.
 *          Skipped automatically when no database is reachable. No external
 *          side effects: only creates/cleans its own uniquely named rows.
 * Backlinks: src/lib/server/nodes/{service,auth}.ts
 * Last: 2025-12-31
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Client } from 'pg';

const url = process.env.DATABASE_URL || 'postgresql://ventero:ventero@localhost:5432/ventero';
let ready = false;
let client: Client | null = null;

beforeAll(async () => {
  try {
    client = new Client({ connectionString: url, connectionTimeoutMillis: 1500 });
    await client.connect();
    ready = true;
  } catch {
    ready = false;
  }
});
afterAll(async () => {
  if (client) await client.end().catch(() => {});
});

function openssl(args: string[], cwd: string): void {
  const r = spawnSync('openssl', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
}

describe('node enrollment lifecycle against test DB', () => {
  const tag = `vitest-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maritornes-flow-'));

  it('enrolls, approves, issues, authenticates, and revokes', async () => {
    if (!ready || !client) return; // DB unavailable: skip proof without faking it
    mkdir(tmp);
    // CA + node key/CSR
    openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '2', '-subj', `/CN=${tag}-ca`, '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign'], tmp);
    openssl(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'node.key'], tmp);
    openssl(['req', '-new', '-key', 'node.key', '-out', 'node.csr', '-subj', `/CN=israfel-${tag}`], tmp);
    process.env.MARITORNES_CA_KEY = fs.readFileSync(path.join(tmp, 'ca.key'), 'utf8');
    process.env.MARITORNES_CA_CERT = fs.readFileSync(path.join(tmp, 'ca.crt'), 'utf8');

    const svc = await import('$lib/server/nodes/service');
    const auth = await import('$lib/server/nodes/auth');
    svc.resetRateLimits();

    const csrPem = fs.readFileSync(path.join(tmp, 'node.csr'), 'utf8');
    const fp = (await import('$lib/server/nodes/ca')).csrKeyFingerprint(csrPem);
    const started = await svc.startEnrollment(
      { key_fingerprint: fp, hostname: `israfel-${tag}`, gpu_count: 1 },
      'https://ventero.test'
    );
    expect(started.enroll_code).toMatch(/^[A-Z0-9]{8}$/);
    expect((await svc.pollEnrollment(started.enroll_code)).status).toBe('pending');

    // Approve as an admin (audit user must exist for FK)
    const approver = 'test-admin-' + tag;
    await client.query(
      `insert into principals (discord_user_id, role, role_snapshot) values ($1,'admin','{}'::jsonb) on conflict do nothing`,
      [approver]
    );
    const approved = await svc.approveEnrollment(started.enroll_code, approver, {
      trust_profile: 'TRUSTED_SMOKE',
      name: `node-${tag}`,
      gpu_count: 1,
    });
    expect(approved.worker_id).toBeTruthy();
    expect((await svc.pollEnrollment(started.enroll_code)).status).toBe('approved');

    const issued = await svc.issueEnrollmentCert(started.enroll_code, csrPem);
    expect(issued.cert_pem).toContain('BEGIN CERTIFICATE');
    expect(issued.cert_fingerprint).toMatch(/^[0-9a-f]{64}$/);
    // Single-use code
    await expect(svc.issueEnrollmentCert(started.enroll_code, csrPem)).rejects.toThrow();

    // Auth with the issued cert fingerprint succeeds; X-Node-Id is ignored.
    const der = Buffer.from(
      issued.cert_pem.split(/\r?\n/).filter((l) => l && !l.startsWith('-----')).join(''),
      'base64'
    );
    const fingerprint = createHash('sha256').update(der).digest('hex');
    expect(fingerprint).toBe(issued.cert_fingerprint);
    const request = new Request('https://nodes.test/api/v1/node/heartbeat', {
      headers: { 'client-cert': `:${der.toString('base64')}:`, 'x-node-id': 'someone-else' },
    });
    const identity = await auth.requireNodeCert({ request });
    expect(identity.workerId).toBe(approved.worker_id);

    // Heartbeat + inventory (monotonic revision) + reconcile
    const hb = await svc.applyHeartbeat(identity.workerId, svc.parseHeartbeat({ local_state: 'PAUSED' }));
    expect(hb.state).toBeTruthy();
    await svc.applyInventory(identity.workerId, svc.parseInventory({ revision: 1, accelerators: [{ uuid: 'GPU-0' }] }));
    await expect(
      svc.applyInventory(identity.workerId, svc.parseInventory({ revision: 1, accelerators: [{ uuid: 'GPU-0' }] }))
    ).rejects.toThrow();
    const reconciled = await svc.reconcileNode(identity.workerId);
    expect(reconciled).toMatchObject({ recovery_hint: 'idle', scheduler: 'clearml', action_required: 'none' });

    // Vesting cert is visible in node_credentials
    const cred = await client.query(
      `select cert_fingerprint, revoked_at from node_credentials where cert_fingerprint=$1`,
      [issued.cert_fingerprint]
    );
    expect(cred.rowCount).toBe(1);

    // Revocation → 403 on the next request (defense in depth, independent of Cloudflare)
    await svc.revokeCredential(issued.cert_fingerprint);
    await expect(auth.requireNodeCert({ request })).rejects.toMatchObject({
      status: 403,
      body: { message: 'node certificate revoked' },
    });

    // Unknown cert → 403, no cert → 401
    const unknownDer = Buffer.concat([der, Buffer.from([0])]);
    await expect(
      auth.requireNodeCert({
        request: new Request('https://nodes.test/x', {
          headers: { 'client-cert': `:${unknownDer.toString('base64')}:` },
        }),
      })
    ).rejects.toMatchObject({ status: 403, body: { message: 'unknown node certificate' } });
    await expect(
      auth.requireNodeCert({ request: new Request('https://nodes.test/x') })
    ).rejects.toMatchObject({ status: 401 });

    // Cleanup rows for this test only
    await client.query('delete from node_credentials where worker_id = $1', [approved.worker_id]);
    await client.query('delete from enroll_sessions where code = $1', [started.enroll_code]);
    await client.query('delete from workers where id = $1', [approved.worker_id]);
    await client.query('delete from principals where discord_user_id = $1', [approver]);
  });
});

function mkdir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}
