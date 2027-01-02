/**
 * File: tests/integrations-db.test.ts
 * Purpose: DB proof for the Integrations pipeline — encrypted secrets (stored
 *          ciphertext ≠ plaintext, masked API values, master-key rotation),
 *          versioned config + rollback + audit actor, status transitions via
 *          Test connection with a local mock transport, and fail-closed
 *          per-operation behavior when ClearML is unconfigured. Skips without
 *          PostgreSQL.
 * Backlinks: src/lib/server/integrations/{store,service,crypto,runtime}.ts
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { auditEvents } from '$lib/db/schema';
import {
  listSecretsMasked,
  putSecret,
  readSecret,
  rotateMasterKey,
} from '$lib/server/integrations/store';
import {
  getIntegrationView,
  listIntegrationViews,
  rollbackIntegrationConfig,
  runConnectionTest,
  saveIntegrationConfig,
} from '$lib/server/integrations/service';
import { invalidateIntegrationCache, resolveClearMlConnection } from '$lib/server/integrations/runtime';

const url =
  process.env.DATABASE_URL || 'postgresql://ventero:ventero@localhost:5432/ventero';
let client: Client | null = null;
let ready = false;
let server: Server | null = null;
let authStatus = 200;
const saved: Record<string, string | undefined> = {};
const KEY1 = randomBytes(32).toString('base64');
const KEY2 = randomBytes(32).toString('base64');

function setEnv(k: string, v: string | undefined) {
  if (!(k in saved)) saved[k] = process.env[k];
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}

beforeAll(async () => {
  setEnv('APP_ENV', 'development');
  setEnv('VENTERO_MASTER_KEY', KEY1);
  setEnv('VENTERO_MASTER_KEY_PREVIOUS', undefined);
  for (const k of ['CLEARML_API_HOST', 'CLEARML_API_ACCESS_KEY', 'CLEARML_API_SECRET_KEY', 'CLEARML_PROJECT', 'CLEARML_TRUSTED_QUEUE']) {
    setEnv(k, undefined);
  }
  client = new Client({ connectionString: url, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    ready = true;
  } catch {
    ready = false;
  }
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      const endpoint = (req.url ?? '').replace(/^\/+/, '');
      res.setHeader('Content-Type', 'application/json');
      if (authStatus !== 200) {
        res.statusCode = authStatus;
        res.end(JSON.stringify({ error: 'denied' }));
        return;
      }
      if (endpoint === 'auth.login') {
        res.end(JSON.stringify({ token: 'stub-token' }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  if (client) await client.end().catch(() => {});
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function resetIntegrations() {
  if (!ready) return;
  await client!.query('ALTER TABLE IF EXISTS integration_secrets DISABLE TRIGGER ALL');
  await client!.query('DELETE FROM integration_secrets');
  await client!.query('DELETE FROM integration_config_revisions');
  await client!.query('DELETE FROM integration_config');
  invalidateIntegrationCache();
}

beforeEach(async () => {
  await resetIntegrations();
  authStatus = 200;
  setEnv('VENTERO_MASTER_KEY', KEY1);
  setEnv('VENTERO_MASTER_KEY_PREVIOUS', undefined);
});

describe('integrations DB pipeline', () => {
  it('store secrets encrypted, API masked, rotation keeps working', async () => {
    if (!ready) return;
    const plaintext = 'super-secret-clearml-key-9876';
    await putSecret({ integration: 'clearml', key: 'accessKey', value: plaintext, actor: 'admin-1' });
    const raw = await client!.query(
      'SELECT ciphertext, wrapped_dek, key_id FROM integration_secrets WHERE integration=$1 AND key=$2',
      ['clearml', 'accessKey'],
    );
    expect(raw.rows[0].ciphertext).not.toContain(plaintext);
    expect(raw.rows[0].wrapped_dek).not.toContain(plaintext);
    const view = await getIntegrationView('clearml');
    expect(JSON.stringify(view)).not.toContain(plaintext);
    expect(view.secrets[0].masked).toBe('••••9876');
    expect(await readSecret('clearml', 'accessKey')).toBe(plaintext);

    // Rotate master key using previous-key support, then re-wrap.
    setEnv('VENTERO_MASTER_KEY', KEY2);
    setEnv('VENTERO_MASTER_KEY_PREVIOUS', KEY1);
    const rotated = await rotateMasterKey();
    expect(rotated.rotated).toBe(1);
    const maskedAfter = await listSecretsMasked('clearml');
    expect(maskedAfter[0].key_id).not.toBe(raw.rows[0].key_id);
    // Previous key removed: new key alone reads the secret.
    setEnv('VENTERO_MASTER_KEY_PREVIOUS', undefined);
    expect(await readSecret('clearml', 'accessKey')).toBe(plaintext);
  });

  it('versioned config edit creates revisions; rollback restores; audit records actor', async () => {
    if (!ready) return;
    const v1 = await saveIntegrationConfig({
      integration: 'discord',
      actor: 'admin-1',
      config: { allowedChannelIds: ['111111111111111111'], submissionsEnabled: true, channelProjects: [{ channelId: '111111111111111111', project: 'alpha' }] },
    });
    expect(v1.view.version).toBe(1);
    const v2 = await saveIntegrationConfig({
      integration: 'discord',
      actor: 'admin-2',
      config: { allowedChannelIds: ['222222222222222222'], submissionsEnabled: false },
    });
    expect(v2.view.version).toBe(2);
    expect(v2.changed.sort()).toEqual(['allowedChannelIds', 'channelProjects', 'submissionsEnabled']);
    const rolled = await rollbackIntegrationConfig({ integration: 'discord', version: 1, actor: 'admin-3' });
    expect(rolled.view.version).toBe(3);
    expect(rolled.view.config.allowedChannelIds).toEqual(['111111111111111111']);
    expect(rolled.view.config.submissionsEnabled).toBe(true);
    const revs = await client!.query(
      'SELECT version, change_type, changed_by FROM integration_config_revisions WHERE integration=$1 ORDER BY version',
      ['discord'],
    );
    expect(revs.rows.map((r) => [r.version, r.change_type, r.changed_by])).toEqual([
      [1, 'edit', 'admin-1'],
      [2, 'edit', 'admin-2'],
      [3, 'rollback', 'admin-3'],
    ]);
    const audit = await db.select().from(auditEvents).where(eq(auditEvents.event_type, 'integration.config_rolled_back'));
    expect(audit.some((a) => a.user_id === 'admin-3')).toBe(true);
  });

  it('status transitions through Test connection (mock ClearML transport)', async () => {
    if (!ready) return;
    const port = (server!.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    await saveIntegrationConfig({ integration: 'clearml', actor: 'admin-1', config: { baseUrl, project: 'p', trustedQueue: 'q' } });
    await putSecret({ integration: 'clearml', key: 'accessKey', value: 'ak-1234', actor: 'admin-1' });
    await putSecret({ integration: 'clearml', key: 'secretKey', value: 'sk-5678', actor: 'admin-1' });

    const ok = await runConnectionTest('clearml', 'admin-1');
    expect(ok.ok).toBe(true);
    expect(ok.status).toBe('CONNECTED');
    let view = await getIntegrationView('clearml');
    expect(view.status).toBe('CONNECTED');
    expect(view.last_test_ok).toBe(true);

    authStatus = 401;
    const bad = await runConnectionTest('clearml', 'admin-2');
    expect(bad.ok).toBe(false);
    expect(bad.status).toBe('DISCONNECTED');
    view = await getIntegrationView('clearml');
    expect(view.status).toBe('DISCONNECTED');
    expect(view.last_test_ok).toBe(false);
    const audit = await db.select().from(auditEvents).where(eq(auditEvents.event_type, 'integration.test_connection'));
    expect(audit.length).toBeGreaterThanOrEqual(2);
  });

  it('unconfigured ClearML: dashboard view renders, dependent op fails clearly, others unaffected', async () => {
    if (!ready) return;
    invalidateIntegrationCache();
    const views = await listIntegrationViews();
    expect(views.map((v) => v.id)).toEqual(['discord', 'github', 'clearml']);
    const clearml = views.find((v) => v.id === 'clearml')!;
    expect(clearml.status).toBe('NOT_CONFIGURED');
    await expect(resolveClearMlConnection({} as NodeJS.ProcessEnv)).rejects.toThrow(/Integrations.*ClearML|ClearML is not configured/);
    // Discord config save/read still works while ClearML is unconfigured.
    const d = await saveIntegrationConfig({
      integration: 'discord',
      actor: 'admin-1',
      config: { allowedChannelIds: ['333333333333333333'] },
    });
    expect(d.view.status).toBe('NOT_CONFIGURED');
    expect(d.view.config.allowedChannelIds).toEqual(['333333333333333333']);
  });

  it('rejects private ClearML baseUrl in production mode at config save', async () => {
    if (!ready) return;
    setEnv('APP_ENV', 'production');
    const port = (server!.address() as { port: number }).port;
    await expect(
      saveIntegrationConfig({
        integration: 'clearml',
        actor: 'admin-1',
        config: { baseUrl: `http://127.0.0.1:${port}` },
      }),
    ).rejects.toMatchObject({ status: 422, code: 'ssrf_rejected' });
    setEnv('APP_ENV', 'development');
  });
});
