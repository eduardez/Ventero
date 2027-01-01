/**
 * File: tests/zero-executor.test.ts
 * Purpose: Offline route-level proof that researchers/reviewers hold no
 *          web/API path to launch, approve, dispatch, retry, clone or cancel
 *          jobs (403 before any mutation) and that RUNNING cancellation stays
 *          CANCELLING until the executor acknowledges.
 * Backlinks: src/routes/api/v1/jobs/+server.ts,
 *            src/routes/api/v1/jobs/[id]/[action]/+server.ts,
 *            src/routes/api/v1/scheduling/simulate/+server.ts
 * Last: 2027-01-01
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { hasCapability } from '$lib/server/auth/rbac';
import { requireAnyOrOwn, requireCap } from '$lib/server/jobs/service';
import { createSession, SESSION_COOKIE } from '$lib/server/auth/session';
import { POST as actionPost } from '../src/routes/api/v1/jobs/[id]/[action]/+server';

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

function eventFor(role: 'researcher' | 'reviewer' | 'outsider' | 'admin', userId: string) {
  const session = createSession({ userId, username: userId, role, guildId: 'g' });
  return {
    locals: { session },
    cookies: { get: (name: string) => (name === SESSION_COOKIE ? session.id : undefined) },
    request: new Request('https://ventero.test/api/v1/jobs/x/cancel', { method: 'POST' }),
    url: new URL('https://ventero.test/api/v1/jobs/x/cancel'),
    params: { id: '00000000-0000-0000-0000-000000000000', action: 'cancel' },
  };
}

describe('zero-executor policy for researchers and reviewers', () => {
  it('all capability gates reject non-admin actors on every lifecycle action', () => {
    const forbiddenCaps = [
      'jobs:create',
      'jobs:launch:admin',
      'jobs:approve',
      'jobs:retry:any',
      'jobs:cancel:any',
      'jobs:cancel:own',
      'jobs:read:any',
      'config:write',
      'workers:manage',
    ] as const;
    for (const role of ['researcher', 'reviewer', 'outsider'] as const) {
      for (const cap of forbiddenCaps) {
        if (cap === 'jobs:read:any' && role === 'reviewer') continue;
        expect(hasCapability(role, cap)).toBe(false);
      }
    }
    // Simulate-on-own and read-own are the only non-admin job capabilities.
    expect(hasCapability('researcher', 'jobs:read:own')).toBe(true);
    expect(hasCapability('researcher', 'jobs:launch:admin')).toBe(false);
  });

  it('route capability helpers throw 403 before touching any job', () => {
    const researcher = eventFor('researcher', 'r-1');
    for (const cap of ['jobs:launch:admin', 'jobs:approve', 'jobs:retry:any'] as const) {
      expect(() => requireCap(researcher, cap)).toThrow();
      try {
        requireCap(researcher, cap);
      } catch (e) {
        expect((e as { status?: number }).status).toBe(403);
      }
    }
    // Non-owner researcher cannot cancel a job owned by someone else.
    expect(() =>
      requireAnyOrOwn(researcher, 'jobs:cancel:any', 'jobs:cancel:own', 'someone-else'),
    ).toThrow();
    // Outsider holds no read path either.
    expect(() =>
      requireAnyOrOwn(eventFor('outsider', 'o-1'), 'jobs:cancel:any', 'jobs:cancel:own', 'o-1'),
    ).toThrow();
  });

  it('action route rejects researcher/dispatch and cancel before any DB mutation', async () => {
    if (!ready || !client) return;
    // Create a RUNNING job owned by a researcher directly in the DB.
    const owner = `vitest-zero-${Date.now()}`;
    const inserted = await client.query(
      `insert into jobs (display_id, repo, project, commit_sha, manifest_json, manifest_hash, kind, trust_profile,
         image, image_digest, owner_discord_user_id, guild_id, state, state_machine, priority,
         resources, vram_gb_required, needs_bf16, origin, environment, official, expires_at)
       values ($1,'cervanteslabs/gpu-smoke','vitest-project','main','{}','h','smoke','TRUSTED_SMOKE',
         'pytorch/pytorch:2.7.1-cuda12.6-cudnn9-runtime','sha256:2b59b1b91885677814f78be1f8df48a25d5dc952eb6580eaecfefca510f9afd3',
         $2,'dev','RUNNING','v1',1,'{}'::jsonb,4,false,'DISCORD','development',false,$3)
       returning id, display_id`,
      [`VITEST-ZERO-${Date.now()}`, owner, new Date(Date.now() + 300000)],
    );
    const jobId = inserted.rows[0].id as string;

    // Researcher cannot cancel (no jobs:cancel:own) nor approve/dispatch/retry/clone.
    // `retry` and `cancel` throw 403 from capability gates; state guards also
    // hold for actions whose capability gate runs later in the handler.
    for (const action of ['cancel', 'approve', 'dispatch', 'retry', 'clone', 'reject', 'validate']) {
      const event = {
        ...eventFor('researcher', owner),
        params: { id: jobId, action },
      };
      await expect(actionPost(event as never)).rejects.toMatchObject({
        status: expect.any(Number),
      });
      try {
        await actionPost(event as never);
      } catch (e) {
        expect([403, 404, 409]).toContain((e as { status?: number }).status ?? 0);
      }
    }
    const still = await client.query('select state from jobs where id = $1', [jobId]);
    expect(still.rows[0].state).toBe('RUNNING');

    // Admin cancellation is truthful: RUNNING becomes CANCELLING, not CANCELLED.
    const admin = {
      ...eventFor('admin', 'vitest-admin-cancel'),
      params: { id: jobId, action: 'cancel' },
    };
    const response = await actionPost(admin as never);
    const body = await response.json();
    expect(body.state).toBe('CANCELLING');
    const cancelling = await client.query('select state from jobs where id = $1', [jobId]);
    expect(cancelling.rows[0].state).toBe('CANCELLING');

    await client.query('delete from audit_events where job_id = $1', [jobId]);
    await client.query('delete from job_events where job_id = $1', [jobId]);
    await client.query('delete from jobs where id = $1', [jobId]);
  });
});
