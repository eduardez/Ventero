/**
 * File: src/lib/server/auth/mfa.ts
 * Purpose: Admin launch hardening (PR05) — RFC 6238 TOTP check for admin
 *          actions and same-origin CSRF enforcement. Fail-closed outside the
 *          local auto-admin dev mode.
 * Backlinks: src/routes/api/v1/jobs/+server.ts, src/lib/server/auth/dev-admin.ts
 * Last: 2025-12-31
 */

import { error } from '@sveltejs/kit';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { devAdminEnabled } from './dev-admin';

const TOTP_PERIOD_SEC = 30;
const TOTP_DIGITS = 6;

/** 6-digit HOTP/TOTP (HMAC-SHA1, base32 secret, 30s window, ±1 step skew). */
export function totpCode(secretBase32: string, counter: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = secretBase32.toUpperCase().replace(/=+$/, '').replace(/\s/g, '');
  let bits = '';
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) throw new Error('invalid base32 secret');
    bits += idx.toString(2).padStart(5, '0');
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  const key = Buffer.from(bytes);
  const msg = Buffer.alloc(8);
  // counter fits 53 bits of JS number; high word zero for realistic counters.
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', key).update(msg).digest();
  const offset = h[h.length - 1] & 0x0f;
  const value =
    ((h[offset] & 0x7f) << 24) |
    ((h[offset + 1] & 0xff) << 16) |
    ((h[offset + 2] & 0xff) << 8) |
    (h[offset + 3] & 0xff);
  return String(value % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

export function verifyTotp(secretBase32: string, code: string, nowMs = Date.now()): boolean {
  if (!/^\d{6}$/.test(code)) return false;
  const counter = Math.floor(nowMs / 1000 / TOTP_PERIOD_SEC);
  for (let skew = -1; skew <= 1; skew += 1) {
    let expected: string;
    try {
      expected = totpCode(secretBase32, counter + skew);
    } catch {
      return false;
    }
    if (timingSafeEqual(Buffer.from(expected), Buffer.from(code))) return true;
  }
  return false;
}

/**
 * Require a valid TOTP code for admin launch. A configured VENTERO_MFA_SECRET
 * is enforced; without it only the dev auto-admin mode is allowed.
 */
export function requireAdminMfa(event: { request: Request }): void {
  const secret = process.env.VENTERO_MFA_SECRET?.trim() ?? '';
  if (!secret) {
    if (devAdminEnabled()) return;
    throw error(503, 'admin MFA is not configured (VENTERO_MFA_SECRET)');
  }
  const code = event.request.headers.get('x-mfa-code')?.trim() ?? '';
  if (!code || !verifyTotp(secret, code)) {
    throw error(403, 'valid X-MFA-Code required');
  }
}

/** Require a same-origin Origin header on state-changing admin requests. */
export function requireSameOrigin(event: { request: Request; url: URL }): void {
  const origin = event.request.headers.get('origin');
  if (!origin || origin !== event.url.origin) {
    throw error(403, 'same-origin Origin header required');
  }
}
