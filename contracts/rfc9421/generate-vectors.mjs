#!/usr/bin/env node
// Generates vectors.json for the RFC 9421 profile (contracts/rfc9421/PROFILE.md).
// node:crypto only; run: node contracts/rfc9421/generate-vectors.mjs
import { generateKeyPairSync, createHash, createPublicKey, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const b64 = (b) => Buffer.from(b).toString('base64');
const b64url = (b) => Buffer.from(b).toString('base64url');
const hex = (b) => Buffer.from(b).toString('hex');
const sha256 = (b) => createHash('sha256').update(b).digest();

// SPKI extraction: export PEM public key, parse DER, sha256 it.
function spkiFingerprint(publicKey) {
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const der = Buffer.from(
    pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''),
    'base64'
  );
  return { pem: pem.toString(), der, fingerprint: hex(sha256(der)) };
}

function ecdsaP1363(privateKey, data) {
  const derSig = cryptoSign('sha256', data, privateKey);
  // DER -> raw R||S (P-256: 32+32)
  let offset = 2;
  if (derSig[1] & 0x80) offset += derSig[1] & 0x7f;
  const readInt = () => {
    const len = derSig[offset + 1];
    const start = offset + 2;
    const v = derSig.subarray(start, start + len);
    offset = start + len;
    return Buffer.concat([Buffer.alloc(32).fill(0), v]).subarray(-32); // left-pad to 32
  };
  const r = readInt();
  const s = readInt();
  return Buffer.concat([r, s]);
}

function buildCase({ id, method, uri, host, body, key, omit, tamperSig, temporal, expect, notes }) {
  const host_ = host ?? new URL(uri).host;
  const covered = ['@method', '@target-uri', 'host'];
  const headers = { host: host_ };
  if (body !== undefined) {
    covered.push('content-digest', 'content-length');
    headers['content-digest'] = `sha-256=:${b64(sha256(body))}:`;
    headers['content-length'] = String(body.length);
  }
  const fp = spkiFingerprint(key.publicKey);
  const created = temporal?.created ?? 1730000000;
  const expires = temporal?.expires ?? created + 300;
  const nonce = temporal?.nonce ?? 'AAAAAAAAAAAAAAAAAAAAAA'; // 16B base64url
  const params = covered.map((c) => `"${c}"`).join(' ');
  let sigInput = `sig1=(${params});created=${created};expires=${expires};nonce="${nonce}";keyid="${fp.fingerprint}";alg="ecdsa-p256-sha256"`;
  if (omit?.alg) sigInput = `sig1=(${params});created=${created};expires=${expires};nonce="${nonce}";keyid="${fp.fingerprint}"`;
  const base = [
    `"@method": ${method}`,
    `"@target-uri": ${uri}`,
    `"host": ${host_}`,
    ...(body !== undefined
      ? [`"content-digest": ${headers['content-digest']}`, `"content-length": ${headers['content-length']}`]
      : []),
    `"@signature-params": ${sigInput.slice('sig1='.length)}`,
  ].join('\n');
  let signature = ecdsaP1363(key.privateKey, Buffer.from(base, 'utf8'));
  if (tamperSig) signature[63] ^= 0xff;
  return {
    id,
    expect,
    notes,
    method,
    uri,
    host: host_,
    body_b64: body !== undefined ? b64(body) : null,
    headers: {
      ...(body !== undefined
        ? { 'content-digest': headers['content-digest'], 'content-length': headers['content-length'] }
        : {}),
      ...(omit?.signatureInput ? {} : { 'signature-input': sigInput }),
      ...(omit?.signature ? {} : { signature: `sig1=:${b64(signature)}:` }),
    },
    signature_input: omit?.signatureInput ? null : sigInput,
    signature_base: omit?.signatureInput ? null : base,
    public_key_pem: fp.pem,
    key_fingerprint: fp.fingerprint,
  };
}

const nodeKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const otherKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const BODY = Buffer.from(JSON.stringify({ local_state: 'available', capacity: { paused: false } }), 'utf8');

const vectors = [
  buildCase({ id: 'valid-post-body', method: 'POST', uri: 'https://nodes.example.com/api/v1/node/heartbeat', body: BODY, key: nodeKey, expect: 'verify-ok' }),
  buildCase({ id: 'valid-get-bodyless', method: 'GET', uri: 'https://nodes.example.com/api/v1/node/reconcile', key: nodeKey, expect: 'verify-ok' }),
  buildCase({ id: 'tampered-signature', method: 'POST', uri: 'https://nodes.example.com/api/v1/node/heartbeat', body: BODY, key: nodeKey, tamperSig: true, expect: 'verify-fail' }),
  { ...buildCase({ id: 'wrong-key', method: 'POST', uri: 'https://nodes.example.com/api/v1/node/heartbeat', body: BODY, key: nodeKey, expect: 'verify-fail' }),
    notes: 'signature made by nodeKey but public_key_pem belongs to otherKey',
    public_key_pem: spkiFingerprint(otherKey.publicKey).pem },
  buildCase({ id: 'expired-window', method: 'POST', uri: 'https://nodes.example.com/api/v1/node/heartbeat', body: BODY, key: nodeKey, temporal: { created: 1730000000, expires: 1730000100 }, expect: 'temporal-reject', notes: 'assume now=1730000500' }),
  buildCase({ id: 'missing-content-digest', method: 'POST', uri: 'https://nodes.example.com/api/v1/node/heartbeat', body: BODY, key: nodeKey, omit: { signatureInput: false }, expect: 'profile-reject', notes: 'header block omits content-digest/content-length even though body exists; constructor cannot emit this — constructed below' }),
  buildCase({ id: 'missing-signature', method: 'POST', uri: 'https://nodes.example.com/api/v1/node/heartbeat', body: BODY, key: nodeKey, omit: { signature: true }, expect: 'reject' }),
  buildCase({ id: 'malformed-sfv', method: 'POST', uri: 'https://nodes.example.com/api/v1/node/heartbeat', body: BODY, key: nodeKey, omit: { signatureInput: true }, expect: 'reject' }),
];

// missing-content-digest: take valid-post-body base but drop covered components and headers
const valid = vectors[0];
const stripped = JSON.parse(JSON.stringify(valid));
stripped.id = 'missing-content-digest';
stripped.expect = 'profile-reject';
stripped.signature_input = stripped.signature_input.replace('"content-digest" "content-length" ', '');
stripped.signature_base = stripped.signature_base
  .split('\n')
  .filter((l) => !l.startsWith('"content-digest') && !l.startsWith('"content-length'))
  .join('\n');
delete stripped.headers['content-digest'];
delete stripped.headers['content-length'];
vectors[5] = stripped;

// tampered-body: same signature as valid-post-body but different body/digest
const tampered = JSON.parse(JSON.stringify(valid));
tampered.id = 'tampered-body';
tampered.expect = 'digest-mismatch';
tampered.body_b64 = b64(Buffer.from('{"local_state":"evil"}'));
tampered.notes = 'signature/content-digest from valid-post-body, body changed';
vectors.splice(2, 0, tampered);

const out = { profile: 'rfc9421-p256-v1', content_digest_alg: 'sha-256', signature_alg: 'ecdsa-p256-sha256', now_reference: 1730000500, cases: vectors };
writeFileSync(new URL('./vectors.json', import.meta.url), JSON.stringify(out, null, 2) + '\n');

// self-check: every verify-ok case verifies with node:crypto
let ok = 0;
for (const c of vectors) {
  if (c.expect !== 'verify-ok') continue;
  const der = Buffer.from(c.public_key_pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
  const keyObj = createPublicKey({ key: der, format: 'der', type: 'spki' });
  // rebuild DER signature from raw R||S in headers
  const raw = Buffer.from(c.headers.signature.match(/:([^:]+):/)[1], 'base64');
  const r = raw.subarray(0, 32), s = raw.subarray(32);
  const toDer = (v) => {
    let i = 0; while (i < v.length - 1 && v[i] === 0) i++;
    let b = v.subarray(i);
    if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
    return Buffer.from([0x02, b.length, ...b]);
  };
  const derSig = Buffer.concat([Buffer.from([0x30, toDer(r).length + toDer(s).length]), toDer(r), toDer(s)]);
  const res = cryptoVerify('sha256', Buffer.from(c.signature_base, 'utf8'), keyObj, derSig);
  if (!res) throw new Error(`self-check failed: ${c.id}`);
  ok++;
}
console.log(`vectors.json written: ${vectors.length} cases, ${ok} verify-ok self-checked`);
