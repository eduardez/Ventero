/**
 * File: tests/node-db-flow.test.ts
 * Purpose: DB-backed (local test Postgres) RFC 9421 node lifecycle —
 *          enrollment start → approve → signed activate → heartbeat →
 *          inventory → reconcile → rotate-key → revoked key rejected; replay
 *          of a nonce rejected; identity never from headers. Skipped when no
 *          database is reachable; cleans only its own uniquely named rows.
 * Backlinks: src/routes/api/v1/{enroll/activate,node/*,attempts/*}, src/lib/server/nodes/*
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateKeyPairSync, sign as cryptoSign, createHash, type KeyObject } from 'node:crypto';
import { Client } from 'pg';
import { POST as activatePOST } from '../src/routes/api/v1/enroll/activate/+server';
import { POST as heartbeatPOST } from '../src/routes/api/v1/node/heartbeat/+server';
import { PUT as inventoryPUT } from '../src/routes/api/v1/node/inventory/+server';
import { GET as reconcileGET } from '../src/routes/api/v1/node/reconcile/+server';
import { POST as rotatePOST } from '../src/routes/api/v1/node/rotate-key/+server';
import { requireNodeSignature } from '$lib/server/nodes/auth';
import { computeContentDigest } from '$lib/server/nodes/signature';
import * as svc from '$lib/server/nodes/service';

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

interface KeyMaterial {
  publicKeyPem: string;
  fingerprint: string;
  privateKey: KeyObject;
}

function makeKey(): KeyMaterial {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const der = Buffer.from(
    publicKeyPem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''),
    'base64',
  );
  return {
    publicKeyPem,
    fingerprint: createHash('sha256').update(der).digest('hex'),
    privateKey,
  };
}

let nonceCounter = 0;
function nextNonce(): string {
  nonceCounter += 1;
  const b = Buffer.alloc(16);
  b.writeUInt32BE(Date.now() % 0xffffffff, 0);
  b.writeUInt32BE(nonceCounter, 4);
  b.write('n0nc3', 8);
  return b.toString('base64url');
}

/** Sign a request per contracts/rfc9421/PROFILE.md and return a Request. */
function signedRequest(
  key: KeyMaterial,
  method: string,
  uri: string,
  body?: string,
  extraHeaders: Record<string, string> = {},
): Request {
  const host = new URL(uri).host;
  const now = Math.floor(Date.now() / 1000);
  const hasBody = body !== undefined && body.length > 0;
  const components = ['@method', '@target-uri', 'host'];
  const headers: Record<string, string> = { host, ...extraHeaders };
  if (hasBody) {
    components.push('content-digest', 'content-length');
    headers['content-digest'] = computeContentDigest(Buffer.from(body, 'utf8'));
    headers['content-length'] = String(Buffer.byteLength(body, 'utf8'));
  }
  const sigInput = `sig1=(${components.map((c) => `"${c}"`).join(' ')});created=${now};expires=${now + 300};nonce="${nextNonce()}";keyid="${key.fingerprint}";alg="ecdsa-p256-sha256"`;
  const baseLines = [
    `"@method": ${method}`,
    `"@target-uri": ${uri}`,
    `"host": ${host}`,
    ...(hasBody
      ? [`"content-digest": ${headers['content-digest']}`, `"content-length": ${headers['content-length']}`]
      : []),
    `"@signature-params": ${sigInput.slice('sig1='.length)}`,
  ];
  const sig = cryptoSign('sha256', Buffer.from(baseLines.join('\n'), 'utf8'), {
    key: key.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  headers['signature-input'] = sigInput;
  headers.signature = `sig1=:${sig.toString('base64')}:`;
  return new Request(uri, { method, headers, body: hasBody ? body : undefined });
}

function ev(request: Request) {
  return {
    request,
    params: {},
    url: new URL(request.url),
    getClientAddress: () => '127.0.0.1',
  } as unknown as Parameters<typeof heartbeatPOST>[0];
}

describe('RFC 9421 node lifecycle against test DB', () => {
  const tag = `vitest-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const keyA = makeKey();
  const keyB = makeKey();
  const otherKey = makeKey();

  it('enrolls, activates with proof-of-possession, authenticates, rotates, revokes', async () => {
    if (!ready || !client) return;
    svc.resetRateLimits();
    const c = client;

    const started = await svc.startEnrollment(
      { key_fingerprint: keyA.fingerprint, hostname: `israfel-${tag}`, gpu_count: 1 },
      'https://ventero.test',
    );
    expect(started.enroll_code).toMatch(/^[A-Z0-9]{8}$/);
    expect((await svc.pollEnrollment(started.enroll_code)).status).toBe('pending');

    const approver = 'test-admin-' + tag;
    await c.query(
      `insert into principals (discord_user_id, role, role_snapshot) values ($1,'admin','{}'::jsonb) on conflict do nothing`,
      [approver],
    );
    const approved = await svc.approveEnrollment(started.enroll_code, approver, {
      trust_profile: 'TRUSTED_SMOKE',
      name: `node-${tag}`,
      gpu_count: 1,
    });
    expect(approved.worker_id).toBeTruthy();
    expect((await svc.pollEnrollment(started.enroll_code)).status).toBe('approved');

    const base = 'https://nodes.test';
    const activateBody = JSON.stringify({
      enroll_code: started.enroll_code,
      public_key_pem: keyA.publicKeyPem,
    });
    const activateUri = `${base}/api/v1/enroll/activate`;
    const activateReq = signedRequest(keyA, 'POST', activateUri, activateBody);
    const activated = await activatePOST(ev(activateReq));
    expect(activated.status).toBe(201);
    const activatedBody = await activated.json();
    expect(activatedBody).toMatchObject({
      worker_id: approved.worker_id,
      key_fingerprint: keyA.fingerprint,
    });

    // Replay of the same signed activation request is rejected.
    const activateHeaders = Object.fromEntries(activateReq.headers.entries());
    const activateReplay = await activatePOST(
      ev(new Request(activateUri, { method: 'POST', headers: activateHeaders, body: activateBody })),
    ).then(
      () => null,
      (e: { status?: number }) => e,
    );
    expect(activateReplay?.status).toBe(403);

    // Credential row persisted key-based, no cert columns.
    const cred = await c.query(
      'select key_fingerprint, public_key_pem, cert_fingerprint, revoked_at from node_credentials where worker_id=$1',
      [approved.worker_id],
    );
    expect(cred.rowCount).toBe(1);
    expect(cred.rows[0].key_fingerprint).toBe(keyA.fingerprint);
    expect(cred.rows[0].public_key_pem).toContain('BEGIN PUBLIC KEY');
    expect(cred.rows[0].cert_fingerprint).toBeNull();

    // Worker became AVAILABLE + enrolled.
    const w = await c.query('select state, enrolled_at from workers where id=$1', [approved.worker_id]);
    expect(w.rows[0].state).toBe('AVAILABLE');
    expect(w.rows[0].enrolled_at).toBeTruthy();

    // Heartbeat signed with keyA; spoofed X-Node-Id ignored (identity from key).
    const hbBody = JSON.stringify({ local_state: 'PAUSED' });
    const hbEvent = ev(signedRequest(keyA, 'POST', `${base}/api/v1/node/heartbeat`, hbBody, { 'x-node-id': 'someone-else' }));
    const hbRes = await heartbeatPOST(hbEvent);
    expect(hbRes.status).toBe(200);
    const wAfterHb = await c.query('select local_state, last_heartbeat_at from workers where id=$1', [approved.worker_id]);
    expect(wAfterHb.rows[0].local_state).toBe('PAUSED');
    expect(wAfterHb.rows[0].last_heartbeat_at).toBeTruthy();

    // Inventory PUT; duplicate revision rejected 409.
    const invBody = JSON.stringify({ revision: 1, accelerators: [{ uuid: 'GPU-0' }] });
    const invUri = `${base}/api/v1/node/inventory`;
    const invRes = await inventoryPUT(ev(signedRequest(keyA, 'PUT', invUri, invBody)));
    expect(invRes.status).toBe(200);
    await expect(inventoryPUT(ev(signedRequest(keyA, 'PUT', invUri, invBody)))).rejects.toMatchObject({
      status: 409,
    });

    // Reconcile bodyless GET.
    const rec = await reconcileGET(ev(signedRequest(keyA, 'GET', `${base}/api/v1/node/reconcile`)));
    expect(await rec.json()).toMatchObject({ recovery_hint: 'idle', action_required: 'none' });

    // Identity resolution never trusts body/header node id.
    const { node } = await requireNodeSignature(
      ev(signedRequest(keyA, 'POST', `${base}/api/v1/node/heartbeat`, JSON.stringify({ local_state: 'PAUSED' }))),
    );
    expect(node.workerId).toBe(approved.worker_id);
    expect(node.keyFingerprint).toBe(keyA.fingerprint);

    // Replay: resubmit identical signed request bytes (same nonce) → 403.
    const replayable = signedRequest(keyA, 'POST', `${base}/api/v1/node/heartbeat`, hbBody);
    const replayHeaders = Object.fromEntries(replayable.headers.entries());
    expect((await heartbeatPOST(ev(replayable))).status).toBe(200);
    const replayAgain = new Request(`${base}/api/v1/node/heartbeat`, {
      method: 'POST',
      headers: replayHeaders,
      body: hbBody,
    });
    await expect(heartbeatPOST(ev(replayAgain))).rejects.toMatchObject({
      status: 403,
      body: { message: 'replayed nonce' },
    });

    // Rotate key: signed with old key, new key active immediately; old key
    // still works within the 7-day overlap, superseded_at recorded.
    const rotateBody = JSON.stringify({ new_public_key_pem: keyB.publicKeyPem });
    const rot = await rotatePOST(
      ev(signedRequest(keyA, 'POST', `${base}/api/v1/node/rotate-key`, rotateBody)),
    );
    expect(rot.status).toBe(201);
    expect(await rot.json()).toMatchObject({
      key_fingerprint: keyB.fingerprint,
      supersedes: keyA.fingerprint,
      worker_id: approved.worker_id,
    });
    const overlap = await c.query(
      'select key_fingerprint, superseded_at, revoked_at from node_credentials where worker_id=$1 order by created_at',
      [approved.worker_id],
    );
    expect(overlap.rowCount).toBe(2);
    expect(overlap.rows.find((r) => r.key_fingerprint === keyA.fingerprint).superseded_at).toBeTruthy();
    expect(overlap.rows.find((r) => r.key_fingerprint === keyB.fingerprint).superseded_at).toBeNull();

    // New key authenticates.
    const hbNew = await heartbeatPOST(
      ev(signedRequest(keyB, 'POST', `${base}/api/v1/node/heartbeat`, hbBody)),
    );
    expect(hbNew.status).toBe(200);
    // Old key still inside 7-day overlap.
    const hbOld = await heartbeatPOST(
      ev(signedRequest(keyA, 'POST', `${base}/api/v1/node/heartbeat`, hbBody)),
    );
    expect(hbOld.status).toBe(200);

    // Revoke new key → 403 revoked.
    expect(await svc.revokeCredential(keyB.fingerprint)).toBe(true);
    await expect(
      heartbeatPOST(ev(signedRequest(keyB, 'POST', `${base}/api/v1/node/heartbeat`, hbBody))),
    ).rejects.toMatchObject({ status: 403, body: { message: 'node key revoked' } });

    // Unknown key → 403; missing signature → 401.
    await expect(
      heartbeatPOST(ev(signedRequest(otherKey, 'POST', `${base}/api/v1/node/heartbeat`, hbBody))),
    ).rejects.toMatchObject({ status: 403, body: { message: 'unknown node key' } });
    await expect(
      heartbeatPOST(
        ev(
          new Request(`${base}/api/v1/node/heartbeat`, {
            method: 'POST',
            headers: { host: 'nodes.test', 'x-node-id': approved.worker_id },
            body: hbBody,
          }),
        ),
      ),
    ).rejects.toMatchObject({ status: 401 });

    // Tampered body → digest mismatch → 401.
    const good = signedRequest(keyA, 'POST', `${base}/api/v1/node/heartbeat`, hbBody);
    const tampered = new Request(`${base}/api/v1/node/heartbeat`, {
      method: 'POST',
      headers: { host: 'nodes.test', ...Object.fromEntries(good.headers.entries()) },
      body: JSON.stringify({ local_state: 'AVAILABLE' }),
    });
    await expect(heartbeatPOST(ev(tampered))).rejects.toMatchObject({ status: 401 });

    // Cleanup rows for this test only.
    await c.query('delete from node_request_nonces where key_fingerprint = any($1::text[])', [
      [keyA.fingerprint, keyB.fingerprint, otherKey.fingerprint],
    ]);
    await c.query('delete from node_credentials where worker_id = $1', [approved.worker_id]);
    await c.query('delete from enroll_sessions where code = $1', [started.enroll_code]);
    await c.query('delete from workers where id = $1', [approved.worker_id]);
    await c.query('delete from principals where discord_user_id = $1', [approver]);
  });
});
