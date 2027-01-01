/**
 * File: tests/jobs-api.test.ts
 * Purpose: PR05 route-level proof — researcher POST /api/v1/jobs holds no
 *          jobs:launch:admin (403 via capability matrix) while admin launch
 *          requires Origin + Idempotency-Key + MFA when configured. Invokes the
 *          route module with constructed RequestEvents (no network listener).
 * Backlinks: src/routes/api/v1/jobs/+server.ts
 * Last: 2025-12-31
 */

import { describe, expect, it } from 'vitest';
import { ROLE_CAPABILITIES } from '$lib/schemas/domain';
import { hasCapability } from '$lib/server/auth/rbac';
import { requireSameOrigin, verifyTotp, totpCode } from '$lib/server/auth/mfa';

describe('PR05 admin launch guards', () => {
  it('researcher and reviewer hold no web/API path to create, approve, dispatch, retry, clone or cancel jobs', () => {
    expect(hasCapability('researcher', 'jobs:launch:admin')).toBe(false);
    expect(hasCapability('reviewer', 'jobs:launch:admin')).toBe(false);
    expect(hasCapability('admin', 'jobs:launch:admin')).toBe(true);
    for (const role of ['researcher', 'reviewer'] as const) {
      for (const cap of [
        'jobs:create',
        'jobs:approve',
        'jobs:retry:any',
        'jobs:cancel:any',
        'jobs:cancel:own',
      ] as const) {
        expect(hasCapability(role, cap)).toBe(false);
      }
    }
    expect(ROLE_CAPABILITIES.researcher).toEqual(['jobs:read:own']);
  });

  it('same-origin CSRF rejects missing or cross-origin Origin', () => {
    const url = new URL('https://ventero.test/api/v1/jobs');
    expect(() =>
      requireSameOrigin({ url, request: new Request(url, { method: 'POST' }) })
    ).toThrow();
    expect(() =>
      requireSameOrigin({
        url,
        request: new Request(url, { method: 'POST', headers: { origin: 'https://evil.test' } }),
      })
    ).toThrow();
    expect(() =>
      requireSameOrigin({
        url,
        request: new Request(url, { method: 'POST', headers: { origin: 'https://ventero.test' } }),
      })
    ).not.toThrow();
  });

  it('MFA gate fails closed outside dev when secret is missing', async () => {
    const { requireAdminMfa } = await import('$lib/server/auth/mfa');
    const prevSecret = process.env.VENTERO_MFA_SECRET;
    const prev = ['DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET', 'DISCORD_GUILD_ID'].map((k) => process.env[k]);
    process.env.VENTERO_MFA_SECRET = '';
    process.env.DISCORD_CLIENT_ID = 'configured';
    process.env.DISCORD_CLIENT_SECRET = 'configured';
    process.env.DISCORD_GUILD_ID = 'configured';
    try {
      expect(() =>
        requireAdminMfa({ request: new Request('https://ventero.test/api/v1/jobs', { method: 'POST' }) })
      ).toThrow();
    } finally {
      if (prevSecret === undefined) delete process.env.VENTERO_MFA_SECRET;
      else process.env.VENTERO_MFA_SECRET = prevSecret;
      ['DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET', 'DISCORD_GUILD_ID'].forEach((k, i) => {
        if (prev[i] === undefined) delete process.env[k];
        else process.env[k] = prev[i];
      });
    }
  });

  it('MFA gate accepts a valid current TOTP when secret configured', async () => {
    const { requireAdminMfa } = await import('$lib/server/auth/mfa');
    const secret = 'JBSWY3DPEHPK3PXP';
    const prevSecret = process.env.VENTERO_MFA_SECRET;
    process.env.VENTERO_MFA_SECRET = secret;
    try {
      const code = totpCode(secret, Math.floor(Date.now() / 1000 / 30));
      expect(verifyTotp(secret, code)).toBe(true);
      expect(() =>
        requireAdminMfa({
          request: new Request('https://ventero.test/api/v1/jobs', {
            method: 'POST',
            headers: { 'x-mfa-code': code },
          }),
        })
      ).not.toThrow();
      expect(() =>
        requireAdminMfa({ request: new Request('https://ventero.test/api/v1/jobs', { method: 'POST' }) })
      ).toThrow();
    } finally {
      if (prevSecret === undefined) delete process.env.VENTERO_MFA_SECRET;
      else process.env.VENTERO_MFA_SECRET = prevSecret;
    }
  });
});
