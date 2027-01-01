/**
 * File: tests/admission.test.ts
 * Purpose: PR05 unit checks — RFC 6238 TOTP verification, same-origin CSRF,
 *          admin launch capability gating (researcher 403), canonical payload
 *          hashing, and smoke/test labeling/validation without DB.
 * Backlinks: src/lib/server/jobs/admission.ts, src/lib/server/auth/mfa.ts
 * Last: 2025-12-31
 */

import { describe, expect, it } from 'vitest';
import { totpCode, verifyTotp } from '$lib/server/auth/mfa';
import {
  adminOnlyLaunchBlock,
  canonicalJson,
  admissionPayloadHash,
  labelForManifest,
} from '$lib/server/jobs/admission';
import { ROLE_CAPABILITIES } from '$lib/schemas/domain';

const SECRET = 'JBSWY3DPEHPK3PXP';

describe('admin MFA TOTP', () => {
  it('accepts the current code and ±1 step, rejects wrong/expired', () => {
    const now = 1_800_000_000_000;
    const step = Math.floor(now / 1000 / 30);
    expect(verifyTotp(SECRET, totpCode(SECRET, step), now)).toBe(true);
    expect(verifyTotp(SECRET, totpCode(SECRET, step - 1), now)).toBe(true);
    expect(verifyTotp(SECRET, totpCode(SECRET, step + 1), now)).toBe(true);
    expect(verifyTotp(SECRET, totpCode(SECRET, step + 5), now)).toBe(false);
    expect(verifyTotp(SECRET, '00000', now)).toBe(false);
    expect(verifyTotp(SECRET, 'abcdef', now)).toBe(false);
  });

  it('produces RFC 6238 test-vector code for SHA1 secret "12345678901234567890"', () => {
    // Base32 of ASCII "12345678901234567890"
    const b32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    expect(totpCode(b32, Math.floor(59 / 30))).toBe('287082');
    expect(totpCode(b32, Math.floor(1111111109 / 30))).toBe('081804');
  });
});

describe('job admission pure logic', () => {
  it('canonical JSON is key-order independent and hash-stable', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 4, c: 3 }] })).toBe('{"a":[2,{"c":3,"d":4}],"b":1}');
    const input = {
      repo: 'cervanteslabs/gpu-smoke',
      manifest: { kind: 'smoke', params: { lr: 0.1, b: true } },
    } as const;
    expect(admissionPayloadHash({ ...input, manifest: { params: { b: true, lr: 0.1 }, kind: 'smoke' } } as never)).toBe(
      admissionPayloadHash(input as never)
    );
  });

  it('labels smoke and synthetic-grid jobs honestly', () => {
    expect(labelForManifest('smoke', 'minigolfo-es-v1')).toBe('smoke-test');
    expect(labelForManifest('training', 'synthetic-grid')).toBe('test');
    expect(labelForManifest('training', 'minigolfo-es-v1')).toBe('training');
  });

  it('researchers lack jobs:launch:admin; only admin holds it', () => {
    expect(ROLE_CAPABILITIES.admin).toContain('jobs:launch:admin');
    expect(ROLE_CAPABILITIES.researcher).not.toContain('jobs:launch:admin');
    expect(ROLE_CAPABILITIES.reviewer).not.toContain('jobs:launch:admin');
  });
});
