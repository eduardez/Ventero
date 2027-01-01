/**
 * File: src/lib/server/discord/signature.ts
 * Purpose: Verify Discord HTTP interaction signatures (Ed25519 over
 *          timestamp + raw body) with freshness bounds using Node crypto.
 * Backlinks: src/lib/server/discord/interactions.ts, tests/discord-signature.test.ts
 * Last: 2027-01-01
 */

import { createPublicKey, timingSafeEqual, verify } from 'node:crypto';

export const DISCORD_SIGNATURE_MAX_SKEW_SECONDS = 300;

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export interface SignatureInput {
  publicKeyHex: string;
  signatureHex: string | null;
  timestamp: string | null;
  rawBody: string;
  nowMs?: number;
  maxSkewSeconds?: number;
}

export type SignatureResult =
  | { ok: true }
  | { ok: false; reason: 'missing' | 'malformed' | 'stale' | 'invalid' };

export function verifyDiscordSignature(input: SignatureInput): SignatureResult {
  const { signatureHex, timestamp, publicKeyHex, rawBody } = input;
  if (!signatureHex || !timestamp) return { ok: false, reason: 'missing' };
  if (!/^[0-9a-fA-F]{128}$/.test(signatureHex)) return { ok: false, reason: 'malformed' };
  if (!/^[0-9a-fA-F]{64}$/.test(publicKeyHex)) return { ok: false, reason: 'malformed' };
  if (!/^[0-9]{1,20}$/.test(timestamp)) return { ok: false, reason: 'malformed' };

  const nowMs = input.nowMs ?? Date.now();
  const maxSkew = (input.maxSkewSeconds ?? DISCORD_SIGNATURE_MAX_SKEW_SECONDS) * 1000;
  const tsMs = Number(timestamp) * 1000;
  if (!Number.isFinite(tsMs) || Math.abs(nowMs - tsMs) > maxSkew) {
    return { ok: false, reason: 'stale' };
  }

  try {
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyHex, 'hex')]),
      format: 'der',
      type: 'spki',
    });
    const signature = Buffer.from(signatureHex, 'hex');
    const message = Buffer.concat([Buffer.from(timestamp, 'utf8'), Buffer.from(rawBody, 'utf8')]);
    const ok = verify(null, message, key, signature);
    if (!ok) return { ok: false, reason: 'invalid' };
    return { ok: true };
  } catch {
    return { ok: false, reason: 'invalid' };
  }
}

/** Constant-time string compare for OAuth state/cookie binding. */
export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}
