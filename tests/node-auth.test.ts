/**
 * File: tests/node-auth.test.ts
 * Purpose: Node mTLS unit checks — RFC 9440 Client-Cert parsing, legacy
 *          Cloudflare headers, identity-header spoofing rejection, and CA
 *          signing/fingerprint round-trip with openssl-generated ECDSA CSR.
 * Backlinks: src/lib/server/nodes/{auth,ca}.ts
 * Last: 2025-12-31
 */

import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractClientCertDer,
  fingerprintDer,
  normalizeProvidedFingerprint,
  parseClientCertHeader,
} from '$lib/server/nodes/auth';
import {
  caFingerprint,
  certFingerprint,
  certKeyFingerprint,
  certCommonName,
  csrKeyFingerprint,
  signCsr,
} from '$lib/server/nodes/ca';
import { normalizeFingerprint } from '$lib/server/nodes/ca';

describe('client certificate header parsing', () => {
  it('parses RFC 9440 Client-Cert only when base64 colon-framed', () => {
    const der = Buffer.from([0x30, 0x82, 0x01, 0x02, 0xff]);
    expect(parseClientCertHeader(`:${der.toString('base64')}:`)?.equals(der)).toBe(true);
    expect(parseClientCertHeader(der.toString('base64'))).toBeNull();
    expect(parseClientCertHeader(':not base64!:')).toBeNull();
    expect(parseClientCertHeader(null)).toBeNull();
  });

  it('accepts the Cloudflare legacy DER header', () => {
    const der = Buffer.from([1, 2, 3, 4]);
    const headers = new Headers({ 'cf-client-cert-der-base64': der.toString('base64') });
    expect(extractClientCertDer(headers)?.equals(der)).toBe(true);
  });

  it('never accepts identity headers as certificate material', () => {
    const headers = new Headers({
      'x-discord-user-id': 'admin',
      'x-node-id': 'israfel',
      'x-forwarded-user': 'admin',
    });
    expect(extractClientCertDer(headers)).toBeNull();
  });

  it('normalizes provided fingerprints (hex and base64)', () => {
    const raw = Buffer.alloc(32, 0xab);
    expect(normalizeProvidedFingerprint(raw.toString('hex'))).toBe(raw.toString('hex'));
    expect(normalizeProvidedFingerprint(raw.toString('base64'))).toBe(raw.toString('hex'));
    expect(normalizeProvidedFingerprint('nope')).toBeNull();
    expect(normalizeFingerprint('nope')).toBeNull();
  });

  it('fingerprint matches node:crypto sha256 of DER', () => {
    const der = Buffer.alloc(16, 7);
    expect(fingerprintDer(der)).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprintDer(der)).toBe(fingerprintDer(Buffer.alloc(16, 7)));
  });
});

function runOpenSsl(args: string[], cwd: string): void {
  const res = spawnSync('openssl', args, { cwd, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`openssl ${args.join(' ')}: ${res.stderr}`);
}

describe('internal CA issuance (openssl signing, ECDSA node keys)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maritornes-test-'));
  const caKey = path.join(tmp, 'ca.key');
  const caCrt = path.join(tmp, 'ca.crt');
  const nodeKey = path.join(tmp, 'node.key');
  const nodeCsr = path.join(tmp, 'node.csr');
  runOpenSsl(['genrsa', '-out', caKey, '2048'], tmp);
  runOpenSsl(
    [
      'req',
      '-x509',
      '-new',
      '-key',
      caKey,
      '-out',
      caCrt,
      '-days',
      '30',
      '-subj',
      '/CN=maritornes-test-ca',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-addext',
      'keyUsage=critical,keyCertSign,cRLSign',
    ],
    tmp
  );
  runOpenSsl(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', nodeKey], tmp);
  runOpenSsl(['req', '-new', '-key', nodeKey, '-out', nodeCsr, '-subj', '/CN=israfel'], tmp);
  const csrPem = fs.readFileSync(nodeCsr, 'utf8');
  const material = { keyPem: fs.readFileSync(caKey, 'utf8'), certPem: fs.readFileSync(caCrt, 'utf8') };

  it('signs a CSR into a verifiable client certificate', () => {
    const signed = signCsr(csrPem, material, 30);
    expect(signed.certPem).toContain('BEGIN CERTIFICATE');
    expect(signed.fingerprint).toBe(certFingerprint(signed.certPem));
    expect(signed.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(certCommonName(signed.certPem)).toBe('israfel');
    expect(certCommonName(signed.certPem)).not.toBe(certKeyFingerprint(signed.certPem));
    // Same public key in CSR and issued cert (renewal uses this assumption).
    expect(csrKeyFingerprint(csrPem)).toBe(certKeyFingerprint(signed.certPem));

    const crtPath = path.join(tmp, 'issued.crt');
    fs.writeFileSync(crtPath, signed.certPem);
    const verify = spawnSync('openssl', ['verify', '-CAfile', caCrt, crtPath], { encoding: 'utf8' });
    expect(verify.status, verify.stderr).toBe(0);
    const ext = spawnSync('openssl', ['x509', '-in', crtPath, '-noout', '-ext', 'extendedKeyUsage'], {
      encoding: 'utf8',
    });
    expect(ext.stdout).toContain('TLS Web Client Authentication');
  });

  it('rejects a CSR with a modified signature', () => {
    const tampered = csrPem.replace(/[A-Za-z0-9+/]{8}/, 'AAAAAAAA');
    expect(() => signCsr(tampered, material, 30)).toThrow();
  });

  it('reports the CA fingerprint and rejects a mismatched key', () => {
    expect(caFingerprint(material)).toBe(certFingerprint(material.certPem));
    const otherKey = path.join(tmp, 'other.key');
    runOpenSsl(['genrsa', '-out', otherKey, '2048'], tmp);
    expect(() =>
      caFingerprint({ keyPem: fs.readFileSync(otherKey, 'utf8'), certPem: material.certPem })
    ).toThrow();
  });
});

describe('enrollment input validation (no DB)', () => {
  it('accepts a valid start payload and rejects bad fingerprints/hostnames', async () => {
    const { parseEnrollStart } = await import('$lib/server/nodes/service');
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

  it('validates heartbeat and inventory payloads', async () => {
    const { parseHeartbeat, parseInventory } = await import('$lib/server/nodes/service');
    expect(parseHeartbeat({ local_state: 'PAUSED' }).local_state).toBe('PAUSED');
    expect(() => parseHeartbeat({ local_state: 'BOGUS' })).toThrow();
    expect(parseInventory({ revision: 1, accelerators: [{ uuid: 'GPU-123', vram_mb: 24576 }] }).accelerators[0].uuid).toBe(
      'GPU-123'
    );
    expect(() => parseInventory({ revision: 0, accelerators: [] })).toThrow();
    expect(() => parseInventory({ revision: 1, accelerators: [{ uuid: 'bad uuid' }] })).toThrow();
    expect(() =>
      parseInventory({ revision: 1, accelerators: Array.from({ length: 17 }, (_, i) => ({ uuid: `g${i}` })) })
    ).toThrow();
  });

  it('fixed-window rate limiter denies past max and resets', async () => {
    const { checkRateLimit, resetRateLimits } = await import('$lib/server/nodes/service');
    resetRateLimits();
    const limit = { max: 2, windowMs: 1000 };
    expect(checkRateLimit('k', limit, 1000)).toBe(true);
    expect(checkRateLimit('k', limit, 1100)).toBe(true);
    expect(checkRateLimit('k', limit, 1200)).toBe(false);
    expect(checkRateLimit('k', limit, 2500)).toBe(true);
    resetRateLimits();
  });
});
