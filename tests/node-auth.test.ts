/**
 * File: tests/node-auth.test.ts
 * Purpose: RFC 9421 node signature unit checks — shared test vectors
 *          (contracts/rfc9421/vectors.json) through the pure verifier, plus
 *          strict sfv/profile rejections, temporal window, digest, temporal
 *          helpers, ECDSA P-256 raw R||S sign→verify roundtrip, and payload
 *          validation without DB.
 * Backlinks: src/lib/server/nodes/signature.ts, contracts/rfc9421/PROFILE.md
 */

import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import {
  generateKeyPairSync,
  sign as cryptoSign,
  createHash,
  type KeyObject,
} from 'node:crypto';
import {
  buildRequestSignatureBase,
  checkTemporal,
  computeContentDigest,
  keyFingerprintFromPem,
  parseSignatureHeader,
  parseSignatureInput,
  verifySignedRequest,
  type VerifyResult,
} from '$lib/server/nodes/signature';
import {
  checkRateLimit,
  parseEnrollStart,
  parseHeartbeat,
  parseInventory,
  resetRateLimits,
} from '$lib/server/nodes/service';

interface VectorCase {
  id: string;
  expect: string;
  method: string;
  uri: string;
  host: string;
  body_b64: string | null;
  headers: Record<string, string>;
  signature_base: string | null;
  public_key_pem: string;
  key_fingerprint: string;
}

const vectors = JSON.parse(
  fs.readFileSync(new URL('../contracts/rfc9421/vectors.json', import.meta.url), 'utf8'),
) as { now_reference: number; cases: VectorCase[] };

function runVector(c: VectorCase): VerifyResult {
  const body = c.body_b64 ? Buffer.from(c.body_b64, 'base64') : Buffer.alloc(0);
  const headers: Record<string, string> = { host: c.host, ...c.headers };
  // Vectors expire at created+300 (1730000300) while vectors.now_reference
  // (1730000500) exists to age out expired-window. Evaluate all other cases
  // inside the signing window so each rejection tests its own rule.
  const now = c.expect === 'temporal-reject' ? vectors.now_reference : 1730000100;
  return verifySignedRequest({
    method: c.method,
    url: c.uri,
    headers,
    body,
    publicKeyPem: c.public_key_pem,
    now,
  });
}

describe('RFC 9421 shared test vectors', () => {
  it('has the expected 9 cases', () => {
    expect(vectors.cases.length).toBe(9);
  });

  for (const c of vectors.cases) {
    it(`${c.id} → ${c.expect}`, () => {
      const res = runVector(c);
      switch (c.expect) {
        case 'verify-ok':
          expect(res, JSON.stringify(res)).toMatchObject({ ok: true });
          if (res.ok) expect(res.keyId).toBe(c.key_fingerprint);
          break;
        case 'digest-mismatch':
          expect(res).toMatchObject({ ok: false, reason: 'digest-mismatch' });
          break;
        case 'verify-fail':
          expect(res).toMatchObject({ ok: false, reason: 'verify-fail' });
          break;
        case 'temporal-reject':
          expect(res).toMatchObject({ ok: false, reason: 'temporal-reject' });
          break;
        case 'profile-reject':
          expect(res).toMatchObject({ ok: false, reason: 'profile-reject' });
          break;
        case 'reject':
          expect(res.ok).toBe(false);
          break;
        default:
          throw new Error(`unhandled expectation ${c.expect}`);
      }
    });
  }

  it('both verify-ok vectors verify through the verifier', () => {
    const ok = vectors.cases.filter((c) => c.expect === 'verify-ok');
    expect(ok.length).toBe(2);
    for (const c of ok) expect(runVector(c)).toMatchObject({ ok: true });
  });

  it('reproduces byte-exact signature base for verify-ok vectors', () => {
    for (const c of vectors.cases.filter((x) => x.expect === 'verify-ok' && x.signature_base)) {
      const parsed = parseSignatureInput(c.headers['signature-input']);
      const base = buildRequestSignatureBase(parsed, {
        method: c.method,
        url: c.uri,
        headers: { host: c.host, ...c.headers },
      });
      expect(base).toBe(c.signature_base);
    }
  });
});

describe('strict sfv / profile parsing', () => {
  const valid =
    'sig1=("@method" "@target-uri" "host");created=1730000000;expires=1730000300;nonce="AAAAAAAAAAAAAAAAAAAAAA";keyid="' +
    'a'.repeat(64) +
    '";alg="ecdsa-p256-sha256"';

  it('parses a valid bodyless Signature-Input', () => {
    const p = parseSignatureInput(valid);
    expect(p.components).toEqual(['@method', '@target-uri', 'host']);
    expect(p.serialized.startsWith('("@method" "@target-uri" "host");created=1730000000')).toBe(true);
  });

  const rejects: Array<[string, string]> = [
    ['duplicate label', valid + ',sig1=("@method");created=1;expires=2;nonce="AAAAAAAAAAAAAAAAAAAAAA";keyid="' + 'a'.repeat(64) + '";alg="ecdsa-p256-sha256"'],
    ['wrong label', valid.replace('sig1=', 'sig2=')],
    ['missing alg', valid.replace(';alg="ecdsa-p256-sha256"', '')],
    ['wrong alg', valid.replace('ecdsa-p256-sha256', 'rsa-pss-sha256')],
    ['tag param', valid + ';tag="x"'],
    ['duplicate component', valid.replace('"@method" "@target-uri"', '"@method" "@method"')],
    ['duplicate param', valid + ';created=1730000000'],
    ['leading zero', valid.replace('created=1730000000', 'created=01730000000')],
    ['bad nonce length', valid.replace('AAAAAAAAAAAAAAAAAAAAAA', 'AAAA')],
    ['uppercase keyid', valid.replace('a'.repeat(64), 'A'.repeat(64))],
    ['component param', valid.replace('"@method"', '"@method";req')],
    ['trailing garbage', valid + 'x'],
  ];
  for (const [name, value] of rejects) {
    it(`rejects ${name}`, () => {
      expect(() => parseSignatureInput(value)).toThrow();
    });
  }

  it('rejects non-canonical byte escape in Signature', () => {
    expect(() => parseSignatureHeader('sig1=:no==:')).toThrow();
    expect(parseSignatureHeader('sig1=:' + Buffer.alloc(64).toString('base64') + ':').length).toBe(64);
    expect(() => parseSignatureHeader('sig1=:AAAA:')).toThrow();
    expect(() => parseSignatureHeader('sig1=:' + Buffer.alloc(32).toString('base64') + ':')).toThrow();
  });
});

describe('temporal window and digest helpers', () => {
  it('enforces created skew, max 5-min window and expiry', () => {
    const now = 1_700_000_000;
    expect(checkTemporal({ created: now - 10, expires: now + 100 }, now)).toBeNull();
    expect(checkTemporal({ created: now + 61, expires: now + 100 }, now)).toMatch(/future/);
    expect(checkTemporal({ created: now + 60, expires: now + 100 }, now)).toBeNull();
    expect(checkTemporal({ created: now - 10, expires: now + 291 }, now)).toMatch(/5 minutes/);
    expect(checkTemporal({ created: now - 300, expires: now - 1 }, now)).toMatch(/expired/);
  });

  it('computes RFC 9530 sha-256 content digest', () => {
    const body = Buffer.from('hello');
    const expected = ':' + createHash('sha256').update(body).digest('base64') + ':';
    expect(computeContentDigest(body)).toBe(`sha-256=${expected}`);
  });
});

describe('sign → verify roundtrip (raw R‖S)', () => {
  function p1363Sign(privateKey: KeyObject, data: Buffer): Buffer {
    const der = cryptoSign('sha256', data, privateKey);
    const readInt = (offset: number): [Buffer, number] => {
      const len = der[offset + 1];
      const v = der.subarray(offset + 2, offset + 2 + len);
      return [Buffer.concat([Buffer.alloc(32), v]).subarray(-32), offset + 2 + len];
    };
    let off = 2;
    if (der[1] & 0x80) off += der[1] & 0x80;
    const [r, o1] = readInt(off);
    const [s] = readInt(o1);
    return Buffer.concat([r, s]);
  }

  it('verifies a freshly signed POST and rejects tamper', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const fp = keyFingerprintFromPem(pem)!;
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    const body = Buffer.from(JSON.stringify({ local_state: 'PAUSED' }));
    const now = Math.floor(Date.now() / 1000);
    const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url');
    const uri = 'https://nodes.example.com/api/v1/node/heartbeat';
    const host = 'nodes.example.com';
    const digest = computeContentDigest(body);
    const sigInput = `sig1=("@method" "@target-uri" "host" "content-digest" "content-length");created=${now - 5};expires=${now + 120};nonce="${nonce}";keyid="${fp}";alg="ecdsa-p256-sha256"`;
    const base = [
      `"@method": POST`,
      `"@target-uri": ${uri}`,
      `"host": ${host}`,
      `"content-digest": ${digest}`,
      `"content-length": ${body.length}`,
      `"@signature-params": ${sigInput.slice('sig1='.length)}`,
    ].join('\n');
    const signature = p1363Sign(privateKey, Buffer.from(base, 'utf8'));
    const headers = {
      host,
      'content-digest': digest,
      'content-length': String(body.length),
      'signature-input': sigInput,
      signature: `sig1=:${signature.toString('base64')}:`,
    };
    expect(
      verifySignedRequest({ method: 'POST', url: uri, headers, body, publicKeyPem: pem, now }),
    ).toMatchObject({ ok: true, keyId: fp });
    expect(
      verifySignedRequest({
        method: 'POST',
        url: uri,
        headers,
        body: Buffer.from('tampered'),
        publicKeyPem: pem,
        now,
      }),
    ).toMatchObject({ ok: false, reason: 'digest-mismatch' });
  });
});

describe('enrollment input validation (no DB)', () => {
  it('accepts a valid start payload and rejects bad fingerprints/hostnames', () => {
    const fp = 'a'.repeat(64);
    expect(parseEnrollStart({ key_fingerprint: fp, hostname: 'israfel-01', gpu_count: 2 })).toEqual({
      key_fingerprint: fp,
      hostname: 'israfel-01',
      gpu_count: 2,
    });
    expect(() => parseEnrollStart({ key_fingerprint: 'xyz', hostname: 'israfel' })).toThrow();
    expect(() => parseEnrollStart({ key_fingerprint: fp, hostname: 'bad host!' })).toThrow();
    expect(() => parseEnrollStart({ key_fingerprint: fp, hostname: 'ok', gpu_count: 99 })).toThrow();
  });

  it('validates heartbeat and inventory payloads', () => {
    expect(parseHeartbeat({ local_state: 'PAUSED' }).local_state).toBe('PAUSED');
    expect(() => parseHeartbeat({ local_state: 'BOGUS' })).toThrow();
    expect(parseInventory({ revision: 1, accelerators: [{ uuid: 'GPU-123', vram_mb: 24576 }] }).accelerators[0].uuid).toBe(
      'GPU-123',
    );
    expect(() => parseInventory({ revision: 0, accelerators: [] })).toThrow();
    expect(() => parseInventory({ revision: 1, accelerators: [{ uuid: 'bad uuid' }] })).toThrow();
    expect(() =>
      parseInventory({ revision: 1, accelerators: Array.from({ length: 17 }, (_, i) => ({ uuid: `g${i}` })) }),
    ).toThrow();
  });

  it('fixed-window rate limiter denies past max and resets', () => {
    resetRateLimits();
    const limit = { max: 2, windowMs: 1000 };
    expect(checkRateLimit('k', limit, 1000)).toBe(true);
    expect(checkRateLimit('k', limit, 1100)).toBe(true);
    expect(checkRateLimit('k', limit, 1200)).toBe(false);
    expect(checkRateLimit('k', limit, 2500)).toBe(true);
    resetRateLimits();
  });
});
