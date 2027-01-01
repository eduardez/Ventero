/**
 * File: tests/discord-signature.test.ts
 * Purpose: Offline proof for Ed25519 Discord interaction signature verification:
 *          valid signed payload, tampered body, stale timestamp, malformed and
 *          missing headers, wrong key, constant-time comparison.
 * Backlinks: src/lib/server/discord/signature.ts,
 *            src/routes/api/v1/discord/interactions/+server.ts
 * Last: 2027-01-01
 */

import { describe, expect, it } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import { safeEqual, verifyDiscordSignature } from '$lib/server/discord/signature';

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const publicKeyHex = spki.subarray(spki.length - 32).toString('hex');
  return { publicKeyHex, privateKey };
}

function signed(privateKey: ReturnType<typeof keypair>['privateKey'], timestamp: string, body: string) {
  const sig = sign(null, Buffer.concat([Buffer.from(timestamp, 'utf8'), Buffer.from(body, 'utf8')]), privateKey);
  return sig.toString('hex');
}

describe('Discord interaction signature verification', () => {
  const { publicKeyHex, privateKey } = keypair();
  const body = JSON.stringify({ type: 1, id: '100000000000000001', application_id: '123456789012345678' });
  const nowMs = 1_767_225_600_000;
  const timestamp = String(Math.floor(nowMs / 1000));

  it('accepts a valid signature over timestamp + raw body', () => {
    const signatureHex = signed(privateKey, timestamp, body);
    expect(verifyDiscordSignature({ publicKeyHex, signatureHex, timestamp, rawBody: body, nowMs })).toEqual({ ok: true });
  });

  it('rejects tampered body, wrong key and malformed values', () => {
    const signatureHex = signed(privateKey, timestamp, body);
    expect(
      verifyDiscordSignature({ publicKeyHex, signatureHex, timestamp, rawBody: body + ' ', nowMs }),
    ).toEqual({ ok: false, reason: 'invalid' });
    const other = keypair();
    expect(
      verifyDiscordSignature({ publicKeyHex: other.publicKeyHex, signatureHex, timestamp, rawBody: body, nowMs }),
    ).toEqual({ ok: false, reason: 'invalid' });
    expect(
      verifyDiscordSignature({ publicKeyHex, signatureHex: 'zz', timestamp, rawBody: body, nowMs }),
    ).toEqual({ ok: false, reason: 'malformed' });
    expect(
      verifyDiscordSignature({ publicKeyHex, signatureHex: null, timestamp, rawBody: body, nowMs }),
    ).toEqual({ ok: false, reason: 'missing' });
  });

  it('rejects timestamps outside the allowed skew', () => {
    const oldTs = String(Math.floor(nowMs / 1000) - 301);
    const signatureHex = signed(privateKey, oldTs, body);
    expect(
      verifyDiscordSignature({ publicKeyHex, signatureHex, timestamp: oldTs, rawBody: body, nowMs }),
    ).toEqual({ ok: false, reason: 'stale' });
  });

  it('safeEqual is length-safe and exact', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});
