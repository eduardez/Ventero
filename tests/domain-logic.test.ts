/**
 * File: tests/domain-logic.test.ts
 * Purpose: Fast unit checks for state machine, trust placement, manifest
 *          validation and RBAC capability matrix.
 * Backlinks: src/lib/schemas/domain.ts, src/lib/server/jobs/manifest.ts
 * Last: 2025-12-30
 */

import { describe, expect, it } from 'vitest';
import {
  canPlace,
  canTransition,
  canTransitionWorker,
  ROLE_CAPABILITIES,
  type TrustProfile,
} from '$lib/schemas/domain';
import { parseManifest, resolveRuntimeImage, RUNTIME_CATALOG } from '$lib/server/jobs/manifest';
import { createSession, deleteSessionsForUser, getSession } from '$lib/server/auth/session';
import { devAdminEnabled } from '$lib/server/auth/dev-admin';

describe('job state machine', () => {
  it('allows only declared transitions', () => {
    expect(canTransition('PENDING_REVIEW', 'APPROVED')).toBe(true);
    expect(canTransition('PENDING_REVIEW', 'RUNNING')).toBe(false);
    expect(canTransition('COMPLETED', 'RUNNING')).toBe(false);
    expect(canTransition('FAILED', 'QUEUED')).toBe(true);
    expect(canTransition('RUNNING', 'CANCELLING')).toBe(true);
    expect(canTransition('CANCELLING', 'CANCELLED')).toBe(true);
    expect(canTransition('REJECTED', 'APPROVED')).toBe(false);
  });
});

describe('worker state machine', () => {
  it('enrolls through approval and never jumps straight to AVAILABLE', () => {
    expect(canTransitionWorker('PENDING_ENROLL', 'PENDING_APPROVAL')).toBe(true);
    expect(canTransitionWorker('PENDING_ENROLL', 'AVAILABLE')).toBe(false);
    expect(canTransitionWorker('PENDING_APPROVAL', 'AVAILABLE')).toBe(true);
    expect(canTransitionWorker('OFFLINE', 'AVAILABLE')).toBe(true);
  });

  it('keeps UNCERTAIN as its own state, never a silent AVAILABLE', () => {
    expect(canTransitionWorker('BUSY', 'UNCERTAIN')).toBe(true);
    expect(canTransitionWorker('UNCERTAIN', 'BUSY')).toBe(false);
    expect(canTransitionWorker('UNCERTAIN', 'AVAILABLE')).toBe(true);
  });
});

describe('trust placement matrix', () => {
  it('matches the hard policy', () => {
    const allowed: Array<[TrustProfile, TrustProfile, boolean]> = [
      ['TRUSTED_SMOKE', 'TRUSTED_SMOKE', true],
      ['TRUSTED_SMOKE', 'DEDICATED_SECURE', false],
      ['REVIEWED_RESEARCH', 'DEDICATED_SECURE', true],
      ['REVIEWED_RESEARCH', 'TRUSTED_SMOKE', false],
      ['DEDICATED_SECURE', 'DEDICATED_SECURE', true],
      ['DEDICATED_SECURE', 'REVIEWED_RESEARCH', false],
      ['QUARANTINED', 'DEDICATED_SECURE', false],
    ];
    for (const [job, worker, expected] of allowed) {
      expect(canPlace(job, worker)).toBe(expected);
    }
  });
});

describe('manifest contract', () => {
  const valid = {
    version: 1,
    kind: 'smoke',
    image: 'pytorch-2-7-cuda12',
    entrypoint: 'train.py',
    params: { lr: 0.01, seed: 42 },
    resources: { cpu: 4, ram_gb: 16, gpu: 1 },
    max_runtime_minutes: 10,
  };

  it('accepts a valid v1 manifest', () => {
    const parsed = parseManifest(valid);
    expect(parsed.issues).toEqual([]);
    expect(parsed.image).toContain('pytorch');
    expect(parsed.hash).toHaveLength(64);
  });

  it('rejects traversal and smoke overrun; flags unknown alias', () => {
    expect(parseManifest({ ...valid, image: 'not-real-alias' }).issues.length).toBeGreaterThan(0);
    expect(() =>
      parseManifest({ ...valid, entrypoint: '../escape.py' })
    ).toThrow();
    expect(() =>
      parseManifest({ ...valid, max_runtime_minutes: 11 })
    ).toThrow();
    expect(() =>
      parseManifest({ ...valid, resources: { cpu: 4, ram_gb: 16, gpu: 2 } })
    ).toThrow();
  });

  it('flags allow-list violations as issues without throwing', () => {
    const parsed = parseManifest({ ...valid, dataset: 'private-dataset' });
    expect(parsed.issues.some((i) => i.includes('dataset'))).toBe(true);
  });

  it('resolves only catalog-exact image references, aliases and digests', () => {
    const runtime = RUNTIME_CATALOG['pytorch-2-7-cuda12'];
    expect(resolveRuntimeImage('pytorch-2-7-cuda12')).toEqual({
      alias: 'pytorch-2-7-cuda12',
      image: runtime.image,
      digest: runtime.digest,
    });
    expect(resolveRuntimeImage(runtime.image, runtime.digest).alias).toBe('pytorch-2-7-cuda12');
    expect(resolveRuntimeImage(undefined, runtime.digest).alias).toBe('pytorch-2-7-cuda12');
    expect(() => resolveRuntimeImage('evil/image:latest')).toThrow(/unknown runtime image/);
    expect(() => resolveRuntimeImage(runtime.image, 'sha256:' + '0'.repeat(64))).toThrow(/unknown runtime digest/);
    expect(() => resolveRuntimeImage('evil/image:latest')).toThrow();
  });
});

describe('session revocation', () => {
  it('drops all sessions for a suspended principal only', () => {
    const a1 = createSession({ userId: 'u-a', username: 'a', role: 'researcher', guildId: 'g' });
    const a2 = createSession({ userId: 'u-a', username: 'a', role: 'researcher', guildId: 'g' });
    const b1 = createSession({ userId: 'u-b', username: 'b', role: 'researcher', guildId: 'g' });
    expect(deleteSessionsForUser('u-a')).toBe(2);
    expect(getSession(a1.id)).toBeNull();
    expect(getSession(a2.id)).toBeNull();
    expect(getSession(b1.id)?.userId).toBe('u-b');
  });
});

describe('RBAC capability matrix', () => {
  it('admin holds all; outsider holds none', () => {
    expect(ROLE_CAPABILITIES.admin).toContain('users:manage');
    expect(ROLE_CAPABILITIES.admin).toContain('jobs:approve');
    expect(ROLE_CAPABILITIES.outsider).toEqual([]);
  });
  it('reviewer is read-only oversight: no config, users, approve, dispatch or launch', () => {
    expect(ROLE_CAPABILITIES.reviewer).not.toContain('config:write');
    expect(ROLE_CAPABILITIES.reviewer).not.toContain('users:manage');
    expect(ROLE_CAPABILITIES.reviewer).not.toContain('jobs:approve');
    expect(ROLE_CAPABILITIES.reviewer).not.toContain('jobs:launch:admin');
    expect(ROLE_CAPABILITIES.reviewer).not.toContain('jobs:create');
    expect(ROLE_CAPABILITIES.reviewer).not.toContain('jobs:retry:any');
    expect(ROLE_CAPABILITIES.reviewer).toContain('jobs:read:any');
    expect(ROLE_CAPABILITIES.reviewer).toContain('audit:read');
  });
  it('only admin holds jobs:launch:admin (experimental launch is admin-only)', () => {
    expect(ROLE_CAPABILITIES.admin).toContain('jobs:launch:admin');
    expect(ROLE_CAPABILITIES.reviewer).not.toContain('jobs:launch:admin');
    expect(ROLE_CAPABILITIES.researcher).not.toContain('jobs:launch:admin');
    expect(ROLE_CAPABILITIES.outsider).not.toContain('jobs:launch:admin');
  });
  it('researcher reads own only and holds no web/API launch, approve, dispatch, retry or clone capability', () => {
    expect(ROLE_CAPABILITIES.researcher).toEqual(['jobs:read:own']);
    for (const cap of [
      'jobs:create',
      'jobs:launch:admin',
      'jobs:approve',
      'jobs:retry:any',
      'jobs:cancel:own',
      'jobs:cancel:any',
      'jobs:read:any',
      'config:write',
    ] as const) {
      expect(ROLE_CAPABILITIES.researcher).not.toContain(cap);
    }
  });
});

describe('dev auto-admin gate', () => {
  it('enables auto-admin only in development without Discord credentials', () => {
    const keys = ['APP_ENV', 'NODE_ENV', 'DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET', 'DISCORD_GUILD_ID'] as const;
    const saved = keys.map((k) => process.env[k]);
    try {
      for (const k of keys) delete process.env[k];
      expect(devAdminEnabled()).toBe(true);
      expect(devAdminEnabled({ APP_ENV: 'production' })).toBe(false);
      expect(devAdminEnabled({ NODE_ENV: 'production' })).toBe(false);
      expect(devAdminEnabled({ APP_ENV: 'development', NODE_ENV: 'production' })).toBe(true);
      process.env.DISCORD_CLIENT_ID = 'id';
      process.env.DISCORD_CLIENT_SECRET = 'secret';
      process.env.DISCORD_GUILD_ID = 'guild';
      expect(devAdminEnabled()).toBe(false);
    } finally {
      keys.forEach((k, i) => {
        if (saved[i] === undefined) delete process.env[k];
        else process.env[k] = saved[i];
      });
    }
  });
});
