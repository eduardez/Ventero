/**
 * File: src/lib/server/nodes/ca.ts
 * Purpose: Internal node CA for Maritornes mTLS — loads the CA from env
 *          (MARITORNES_CA_KEY / MARITORNES_CA_CERT), signs node CSRs (30-day
 *          client certs) and computes SHA-256 fingerprints.
 *
 *          Contingency active (ADR-001): node keys are ECDSA P-256 (rcgen),
 *          which node-forge cannot parse/sign. Signing runs through the
 *          `openssl` CLI with a fixed argument vector (no shell), temp files
 *          mode 0600, and cleanup in `finally`. Fingerprints use node:crypto.
 *          The CA private key never leaves the process/temp dir and is never
 *          logged.
 * Backlinks: src/routes/api/v1/enroll/**, src/routes/api/v1/node/**
 * Last: 2025-12-31
 */

import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface CaMaterial {
  keyPem: string;
  certPem: string;
}

export interface SignedCert {
  certPem: string;
  caPem: string;
  fingerprint: string;
  serial: string;
  expiresAt: Date;
}

const NODE_CERT_DAYS = 30;

export class CaError extends Error {
  constructor(
    message: string,
    readonly code: 'not_configured' | 'bad_csr' | 'bad_key' | 'openssl_failed' = 'bad_csr'
  ) {
    super(message);
    this.name = 'CaError';
  }
}

/** Read CA material from env. Throws CaError('not_configured') when absent. */
export function loadCaMaterial(): CaMaterial {
  const keyPem = process.env.MARITORNES_CA_KEY ?? '';
  const certPem = process.env.MARITORNES_CA_CERT ?? '';
  if (!keyPem || !certPem) {
    throw new CaError(
      'node CA is not configured (MARITORNES_CA_KEY, MARITORNES_CA_CERT)',
      'not_configured'
    );
  }
  return { keyPem, certPem };
}

export function isCaConfigured(): boolean {
  return Boolean(process.env.MARITORNES_CA_KEY && process.env.MARITORNES_CA_CERT);
}

/** DER bytes of the first PEM block body. */
function pemToDer(pem: string): Buffer {
  const lines = pem
    .split(/\r?\n/)
    .filter((l) => l && !l.startsWith('-----'));
  if (lines.length === 0) throw new CaError('empty PEM', 'bad_csr');
  return Buffer.from(lines.join(''), 'base64');
}

export function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Hex SHA-256 fingerprint of a PEM certificate's DER bytes. */
export function certFingerprint(pem: string): string {
  return sha256Hex(pemToDer(pem));
}

/** Normalize a client-supplied fingerprint to lowercase hex (64 hex chars). */
export function normalizeFingerprint(value: string): string | null {
  const trimmed = value.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return trimmed.toLowerCase();
  try {
    const buf = Buffer.from(trimmed, 'base64');
    if (buf.length === 32) return buf.toString('hex');
  } catch {
    /* ignore */
  }
  return null;
}

function writePrivate(file: string, data: string): void {
  fs.writeFileSync(file, data, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

function openssl(args: string[], input?: string): { stdout: Buffer; stderr: string } {
  const res = spawnSync('openssl', args, {
    input,
    encoding: 'buffer',
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
  });
  if (res.error) throw new CaError(`openssl failed: ${res.error.message}`, 'openssl_failed');
  const stderr = res.stderr ? res.stderr.toString('utf8') : '';
  if (res.status !== 0) {
    throw new CaError(`openssl exited ${res.status}: ${stderr.trim().slice(0, 200)}`, 'openssl_failed');
  }
  return { stdout: res.stdout as Buffer, stderr };
}

/** Extract the subject CN from a CSR (RFC 2253 output, last CN=... wins). */
function csrCommonName(csrPem: string, tmpDir: string): string {
  const csrPath = path.join(tmpDir, 'node.csr');
  writePrivate(csrPath, csrPem);
  const { stdout } = openssl(['req', '-in', csrPath, '-noout', '-subject', '-nameopt', 'RFC2253']);
  const text = stdout.toString('utf8').trim();
  const match = /(?:^|[,\n=])\s*CN=([^,\n]+)/.exec(text);
  const cn = match?.[1]?.trim();
  if (!cn || !/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(cn)) {
    throw new CaError('CSR has no usable commonName', 'bad_csr');
  }
  return cn;
}

/** SHA-256 fingerprint of the SubjectPublicKeyInfo DER in a CSR. */
export function csrKeyFingerprint(csrPem: string): string {
  const tmp = mkTmp();
  try {
    const csrPath = path.join(tmp, 'node.csr');
    writePrivate(csrPath, csrPem);
    try {
      openssl(['req', '-in', csrPath, '-noout', '-verify']);
    } catch {
      // `openssl req -verify` returns the verification status; reject a bad signature.
      throw new CaError('CSR signature does not verify', 'bad_csr');
    }
    const pub = openssl(['req', '-in', csrPath, '-noout', '-pubkey']).stdout.toString('utf8');
    return sha256Hex(pemToDer(pub));
  } finally {
    rmTmp(tmp);
  }
}

/** SHA-256 fingerprint of the SubjectPublicKeyInfo DER in a certificate. */
export function certKeyFingerprint(certPem: string): string {
  const tmp = mkTmp();
  try {
    const certPath = path.join(tmp, 'node.crt');
    writePrivate(certPath, certPem);
    const pub = openssl(['x509', '-in', certPath, '-noout', '-pubkey']).stdout.toString('utf8');
    return sha256Hex(pemToDer(pub));
  } finally {
    rmTmp(tmp);
  }
}

function mkTmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'maritornes-ca-'));
}

function rmTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

/** Common name of a PEM certificate, or null when unparsable. */
export function certCommonName(pem: string): string | null {
  const tmp = mkTmp();
  try {
    const certPath = path.join(tmp, 'node.crt');
    writePrivate(certPath, pem);
    const { stdout } = openssl(['x509', '-in', certPath, '-noout', '-subject', '-nameopt', 'RFC2253']);
    const match = /(?:^|[,\n=])\s*CN=([^,\n]+)/.exec(stdout.toString('utf8'));
    return match?.[1]?.trim() ?? null;
  } catch {
    return null;
  } finally {
    rmTmp(tmp);
  }
}

/**
 * Sign a node CSR with the internal CA (30-day client auth certificate).
 * The caller enforces hostname ownership before calling this.
 */
export function signCsr(csrPem: string, material: CaMaterial, days = NODE_CERT_DAYS): SignedCert {
  const tmp = mkTmp();
  try {
    const keyPath = path.join(tmp, 'ca.key');
    const caCertPath = path.join(tmp, 'ca.crt');
    const csrPath = path.join(tmp, 'node.csr');
    const extPath = path.join(tmp, 'ext.cnf');
    const signedPath = path.join(tmp, 'node.crt');
    writePrivate(keyPath, material.keyPem);
    writePrivate(caCertPath, material.certPem);
    writePrivate(csrPath, csrPem);

    try {
      const check = spawnSync('openssl', ['pkey', '-in', keyPath, '-noout'], { timeout: 10_000 });
      if (check.status !== 0) throw new Error('CA private key does not parse');
    } catch {
      throw new CaError('CA key/cert cannot be parsed', 'bad_key');
    }
    try {
      spawnSync('openssl', ['x509', '-in', caCertPath, '-noout'], { timeout: 10_000 });
    } catch {
      throw new CaError('CA key/cert cannot be parsed', 'bad_key');
    }

    const cn = csrCommonName(csrPem, tmp);
    const ext = [
      'basicConstraints = critical,CA:FALSE',
      'keyUsage = critical,digitalSignature,keyEncipherment',
      'extendedKeyUsage = clientAuth',
      `subjectAltName = DNS:${cn}`,
      '',
    ].join('\n');
    fs.writeFileSync(extPath, ext, { mode: 0o600 });

    const serial = randomBytes(16).toString('hex').replace(/^0+/, '') || '1';
    const result = spawnSync(
      'openssl',
      [
        'x509',
        '-req',
        '-in',
        csrPath,
        '-CA',
        caCertPath,
        '-CAkey',
        keyPath,
        '-set_serial',
        `0x${serial}`,
        '-days',
        String(days),
        '-sha256',
        '-extfile',
        extPath,
        '-out',
        signedPath,
      ],
      { timeout: 10_000, encoding: 'utf8' }
    );
    if (result.error || result.status !== 0) {
      throw new CaError(
        `CSR signing failed: ${(result.stderr || result.error?.message || '').trim().slice(0, 200)}`,
        'bad_csr'
      );
    }
    const certPem = fs.readFileSync(signedPath, 'utf8');
    return {
      certPem,
      caPem: material.certPem,
      fingerprint: certFingerprint(certPem),
      serial,
      expiresAt: new Date(Date.now() + days * 24 * 60 * 60 * 1000),
    };
  } finally {
    rmTmp(tmp);
  }
}

/** Verify the CA cert/key match and return the CA certificate's fingerprint. */
export function caFingerprint(material: CaMaterial): string {
  const tmp = mkTmp();
  try {
    const keyPath = path.join(tmp, 'ca.key');
    const certPath = path.join(tmp, 'ca.crt');
    writePrivate(keyPath, material.keyPem);
    writePrivate(certPath, material.certPem);
    const keyPub = openssl(['pkey', '-in', keyPath, '-pubout']).stdout.toString('utf8');
    const certPub = openssl(['x509', '-in', certPath, '-noout', '-pubkey']).stdout.toString('utf8');
    if (pemToDer(keyPub).compare(pemToDer(certPub)) !== 0) {
      throw new CaError('CA key and certificate do not match', 'bad_key');
    }
    return certFingerprint(material.certPem);
  } finally {
    rmTmp(tmp);
  }
}
