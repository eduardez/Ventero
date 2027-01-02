/**
 * File: src/lib/server/nodes/signature.ts
 * Purpose: Pure RFC 9421 node request signatures per contracts/rfc9421/PROFILE.md
 *          (single sig1 dictionary entry, strict RFC 8941 sfv, ECDSA P-256 raw
 *          R||S, RFC 9530 sha-256 Content-Digest, 5-min window + 60s skew).
 *          No DB access here; auth.ts composes these with key lookup + nonces.
 * Backlinks: contracts/rfc9421/PROFILE.md, src/lib/server/nodes/auth.ts
 */

import { createHash, createPublicKey, timingSafeEqual, verify } from 'node:crypto';

export const SIGNATURE_ALG = 'ecdsa-p256-sha256';
export const CONTENT_DIGEST_ALG = 'sha-256';
export const MAX_SIGNATURE_HEADER_BYTES = 2 * 1024;
export const MAX_WINDOW_SECONDS = 300;
export const MAX_SKEW_SECONDS = 60;
export const SIGNATURE_LABEL = 'sig1';

export const BODY_COMPONENTS = [
  '@method',
  '@target-uri',
  'host',
  'content-digest',
  'content-length',
] as const;
export const BODYLESS_COMPONENTS = ['@method', '@target-uri', 'host'] as const;

export type VerifyFailureReason =
  | 'missing-signature-input'
  | 'missing-signature'
  | 'size-cap'
  | 'malformed-sfv'
  | 'profile-reject'
  | 'temporal-reject'
  | 'digest-mismatch'
  | 'verify-fail';

export class SignatureReject extends Error {
  constructor(
    public readonly reason: VerifyFailureReason,
    public readonly detail: string,
  ) {
    super(detail);
    this.name = 'SignatureReject';
  }
}

export interface SigInputParsed {
  label: string;
  components: string[];
  created: number;
  expires: number;
  nonce: string;
  keyid: string;
  alg: string;
  /** Canonical `(...);params` serialization for `@signature-params` (no label=). */
  serialized: string;
}

export type VerifyResult =
  | {
      ok: true;
      keyId: string;
      nonce: string;
      created: number;
      expires: number;
      components: string[];
    }
  | { ok: false; reason: VerifyFailureReason; detail: string };

// ---------- key / fingerprint helpers ----------

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Normalize a sha256 fingerprint (64-hex or base64 of 32 bytes) to lowercase hex. */
export function normalizeFingerprint(value: string): string | null {
  const trimmed = value.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return trimmed.toLowerCase();
  try {
    const buf = Buffer.from(trimmed, 'base64');
    if (buf.length === 32 && buf.toString('base64') === trimmed) return buf.toString('hex');
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * Parse a public_key_pem as an EC P-256 SPKI PEM and return its DER bytes, or
 * null when the input is not a valid P-256 public key.
 */
export function spkiDerFromPem(pem: string): Buffer | null {
  if (typeof pem !== 'string') return null;
  const trimmed = pem.trim();
  if (!trimmed.startsWith('-----BEGIN PUBLIC KEY-----') || trimmed.length > 4096) return null;
  try {
    const key = createPublicKey({ key: trimmed, format: 'pem' });
    if (key.asymmetricKeyType !== 'ec') return null;
    const curve = (key.asymmetricKeyDetails as { namedCurve?: string } | undefined)?.namedCurve;
    if (curve !== 'prime256v1') return null;
    return Buffer.from(key.export({ type: 'spki', format: 'der' }));
  } catch {
    return null;
  }
}

/** keyid = lowercase hex SHA-256 of the DER SubjectPublicKeyInfo. */
export function keyFingerprintFromPem(pem: string): string | null {
  const der = spkiDerFromPem(pem);
  return der ? sha256Hex(der) : null;
}

/** RFC 9530 sha-256 Content-Digest header value for a raw body. */
export function computeContentDigest(body: Buffer): string {
  return `${CONTENT_DIGEST_ALG}=:${createHash('sha256').update(body).digest('base64')}:`;
}

// ---------- strict RFC 8941 structured-field parsing ----------

type BareItem =
  | { kind: 'string'; value: string }
  | { kind: 'integer'; value: number }
  | { kind: 'decimal'; value: number }
  | { kind: 'bytes'; value: Buffer }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'token'; value: string };

interface RawParam {
  key: string;
  value: BareItem;
}

class SfvSyntaxError extends Error {}

const TCHAR_RE = /[A-Za-z0-9!#$%&'*+\-.^_`|~:/]/;

class SfvParser {
  private i = 0;
  constructor(private readonly s: string) {}

  private eof(): boolean {
    return this.i >= this.s.length;
  }

  private peek(): string | undefined {
    return this.s[this.i];
  }

  private fail(detail: string): never {
    throw new SfvSyntaxError(detail);
  }

  private skipSp(): void {
    while (this.s[this.i] === ' ') this.i += 1;
  }

  parseKey(): string {
    const start = this.i;
    const first = this.peek();
    if (!first || !(first === '*' || (first >= 'a' && first <= 'z'))) {
      this.fail('invalid key');
    }
    this.i += 1;
    while (this.i < this.s.length && /[a-z0-9_.*-]/.test(this.s[this.i])) this.i += 1;
    const key = this.s.slice(start, this.i);
    if (key.length > 64) this.fail('key too long');
    return key;
  }

  parseBareItem(): BareItem {
    const ch = this.peek();
    if (ch === undefined) this.fail('unexpected end');
    if (ch === '"') return this.parseString();
    if (ch === ':') return this.parseBytes();
    if (ch === '-' || (ch >= '0' && ch <= '9')) return this.parseNumber();
    if (ch === '*' || /[A-Za-z]/.test(ch)) return this.parseToken();
    this.fail(`unexpected character ${JSON.stringify(ch)}`);
  }

  private parseString(): BareItem {
    this.i += 1; // opening "
    let out = '';
    while (this.i < this.s.length) {
      const ch = this.s[this.i];
      if (ch === '"') {
        this.i += 1;
        return { kind: 'string', value: out };
      }
      if (ch === '\\') {
        this.i += 1;
        const next = this.s[this.i];
        if (next !== '"' && next !== '\\') this.fail('invalid string escape');
        out += next;
        this.i += 1;
      } else {
        const code = ch.charCodeAt(0);
        if (code < 0x20 || code > 0x7e) this.fail('invalid string character');
        out += ch;
        this.i += 1;
      }
      if (out.length > 1024) this.fail('string too long');
    }
    this.fail('unterminated string');
  }

  private parseBytes(): BareItem {
    this.i += 1; // opening :
    const start = this.i;
    while (this.i < this.s.length && this.s[this.i] !== ':') {
      if (!/[A-Za-z0-9+/=]/.test(this.s[this.i])) this.fail('invalid byte sequence');
      this.i += 1;
    }
    if (this.peek() !== ':') this.fail('unterminated byte sequence');
    const b64 = this.s.slice(start, this.i);
    this.i += 1;
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(b64)) {
      this.fail('invalid base64 in byte sequence');
    }
    const value = Buffer.from(b64, 'base64');
    if (value.toString('base64') !== b64) this.fail('non-canonical base64 in byte sequence');
    return { kind: 'bytes', value };
  }

  private parseNumber(): BareItem {
    const start = this.i;
    if (this.peek() === '-') this.i += 1;
    const digitsStart = this.i;
    while (this.i < this.s.length && this.s[this.i] >= '0' && this.s[this.i] <= '9') this.i += 1;
    const intPart = this.s.slice(digitsStart, this.i);
    if (!intPart || intPart.length > 15) this.fail('invalid integer');
    if (intPart.length > 1 && intPart[0] === '0') this.fail('leading zero in integer');
    if (this.peek() === '.') {
      this.i += 1;
      const fracStart = this.i;
      while (this.i < this.s.length && this.s[this.i] >= '0' && this.s[this.i] <= '9') this.i += 1;
      const frac = this.s.slice(fracStart, this.i);
      if (frac.length < 1 || frac.length > 3) this.fail('invalid decimal');
      return { kind: 'decimal', value: Number(this.s.slice(start, this.i)) };
    }
    return { kind: 'integer', value: Number(this.s.slice(start, this.i)) };
  }

  private parseToken(): BareItem {
    const start = this.i;
    const first = this.peek() ?? '';
    if (!(first === '*' || /[A-Za-z]/.test(first))) this.fail('invalid token');
    this.i += 1;
    while (this.i < this.s.length && TCHAR_RE.test(this.s[this.i])) this.i += 1;
    const token = this.s.slice(start, this.i);
    if (token === 'true') return { kind: 'boolean', value: true };
    if (token === 'false') return { kind: 'boolean', value: false };
    return { kind: 'token', value: token };
  }

  parseParams(): RawParam[] {
    const params: RawParam[] = [];
    const seen = new Set<string>();
    while (this.peek() === ';') {
      this.i += 1;
      const key = this.parseKey();
      let value: BareItem = { kind: 'boolean', value: true };
      if (this.peek() === '=') {
        this.i += 1;
        value = this.parseBareItem();
      }
      if (seen.has(key)) {
        throw new SignatureReject('profile-reject', `duplicate parameter ${key}`);
      }
      seen.add(key);
      params.push({ key, value });
    }
    return params;
  }

  parseDictionaryMember<T>(parseMember: () => T): Array<[string, T]> {
    const out: Array<[string, T]> = [];
    this.skipSp();
    if (this.eof()) this.fail('empty dictionary');
    for (;;) {
      const key = this.parseKey();
      if (this.peek() !== '=') this.fail('missing = in dictionary member');
      this.i += 1;
      out.push([key, parseMember()]);
      this.skipSp();
      if (this.eof()) break;
      if (this.peek() !== ',') this.fail('expected , in dictionary');
      this.i += 1;
      this.skipSp();
      if (this.eof()) this.fail('trailing comma in dictionary');
    }
    return out;
  }

  parseInnerListItems(): Array<{ item: BareItem; params: RawParam[] }> {
    if (this.peek() !== '(') this.fail('expected (');
    this.i += 1;
    const items: Array<{ item: BareItem; params: RawParam[] }> = [];
    for (;;) {
      this.skipSp();
      if (this.peek() === ')') {
        this.i += 1;
        break;
      }
      const item = this.parseBareItem();
      const params = this.parseParams();
      items.push({ item, params });
      if (this.peek() === ')') {
        this.i += 1;
        break;
      }
      if (this.peek() !== ' ') this.fail('expected space or ) in inner list');
    }
    return items;
  }

  finish(): void {
    this.skipSp();
    if (!this.eof()) this.fail('trailing characters');
  }
}

function serializeBareItem(item: BareItem): string {
  switch (item.kind) {
    case 'string':
      return `"${item.value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    case 'integer':
      return String(item.value);
    case 'decimal':
      return String(item.value);
    case 'bytes':
      return `:${item.value.toString('base64')}:`;
    case 'boolean':
      return item.value ? 'true' : 'false';
    case 'token':
      return item.value;
  }
}

function serializeParams(params: RawParam[]): string {
  let out = '';
  for (const p of params) {
    out += `;${p.key}`;
    if (p.value.kind === 'boolean' && p.value.value === true) continue;
    out += `=${serializeBareItem(p.value)}`;
  }
  return out;
}

const ALLOWED_PARAMS = new Set(['created', 'expires', 'nonce', 'keyid', 'alg']);
const NONCE_RE = /^[A-Za-z0-9_-]{22}$/;
const KEYID_RE = /^[0-9a-f]{64}$/;

interface InnerMember {
  items: Array<{ item: BareItem; params: RawParam[] }>;
  params: RawParam[];
}

/** Parse and validate the Signature-Input header per profile rules 1-10. */
export function parseSignatureInput(header: string): SigInputParsed {
  let members: Array<[string, InnerMember]>;
  try {
    const parser = new SfvParser(header);
    members = parser.parseDictionaryMember<InnerMember>(() => {
      const items = parser.parseInnerListItems();
      const params = parser.parseParams();
      return { items, params };
    });
    parser.finish();
  } catch (e) {
    if (e instanceof SignatureReject) throw e;
    throw new SignatureReject('malformed-sfv', e instanceof Error ? e.message : 'malformed Signature-Input');
  }

  if (members.length !== 1) {
    throw new SignatureReject('profile-reject', 'Signature-Input must contain exactly one signature entry');
  }
  const [label, member] = members[0];
  if (label !== SIGNATURE_LABEL) {
    throw new SignatureReject('profile-reject', `Signature-Input label must be ${SIGNATURE_LABEL}`);
  }

  const components: string[] = [];
  const seenComponents = new Set<string>();
  for (const entry of member.items) {
    if (entry.item.kind !== 'string') {
      throw new SignatureReject('profile-reject', 'covered component must be a string identifier');
    }
    if (entry.params.length > 0) {
      throw new SignatureReject('profile-reject', 'covered component parameters are not allowed');
    }
    const id = entry.item.value;
    if (seenComponents.has(id)) {
      throw new SignatureReject('profile-reject', `duplicate covered component ${id}`);
    }
    seenComponents.add(id);
    components.push(id);
  }

  const values = new Map<string, BareItem>();
  for (const p of member.params) {
    if (!ALLOWED_PARAMS.has(p.key)) {
      throw new SignatureReject('profile-reject', `unknown signature parameter ${p.key}`);
    }
    if (values.has(p.key)) {
      throw new SignatureReject('profile-reject', `duplicate signature parameter ${p.key}`);
    }
    values.set(p.key, p.value);
  }
  for (const required of ALLOWED_PARAMS) {
    if (!values.has(required)) {
      throw new SignatureReject('profile-reject', `missing signature parameter ${required}`);
    }
  }

  const created = values.get('created')!;
  const expires = values.get('expires')!;
  const nonce = values.get('nonce')!;
  const keyid = values.get('keyid')!;
  const alg = values.get('alg')!;
  if (created.kind !== 'integer' || expires.kind !== 'integer') {
    throw new SignatureReject('profile-reject', 'created and expires must be integers');
  }
  if (nonce.kind !== 'string' || keyid.kind !== 'string' || alg.kind !== 'string') {
    throw new SignatureReject('profile-reject', 'nonce, keyid and alg must be strings');
  }
  if (alg.value !== SIGNATURE_ALG) {
    throw new SignatureReject('profile-reject', `alg must be ${SIGNATURE_ALG}`);
  }
  if (!KEYID_RE.test(keyid.value)) {
    throw new SignatureReject('profile-reject', 'keyid must be 64 lowercase hex characters');
  }
  if (!NONCE_RE.test(nonce.value) || Buffer.from(nonce.value, 'base64url').toString('base64url') !== nonce.value) {
    throw new SignatureReject('profile-reject', 'nonce must be base64url of 16 bytes');
  }
  if (created.value < 0 || expires.value < 0) {
    throw new SignatureReject('profile-reject', 'created and expires must be non-negative');
  }

  const serialized = `(${components.map((c) => `"${c}"`).join(' ')})${serializeParams(member.params)}`;
  return {
    label,
    components,
    created: created.value,
    expires: expires.value,
    nonce: nonce.value,
    keyid: keyid.value,
    alg: alg.value,
    serialized,
  };
}

interface SignatureMember {
  item: BareItem;
  params: RawParam[];
}

/** Parse the Signature header: exactly one `sig1=:raw64:` byte sequence, no params. */
export function parseSignatureHeader(header: string): Buffer {
  let members: Array<[string, SignatureMember]>;
  try {
    const parser = new SfvParser(header);
    members = parser.parseDictionaryMember<SignatureMember>(() => {
      const item = parser.parseBareItem();
      const params = parser.parseParams();
      return { item, params };
    });
    parser.finish();
  } catch (e) {
    if (e instanceof SignatureReject) throw e;
    throw new SignatureReject('malformed-sfv', e instanceof Error ? e.message : 'malformed Signature');
  }
  if (members.length !== 1) {
    throw new SignatureReject('profile-reject', 'Signature must contain exactly one signature entry');
  }
  const [label, member] = members[0];
  if (label !== SIGNATURE_LABEL) {
    throw new SignatureReject('profile-reject', `Signature label must be ${SIGNATURE_LABEL}`);
  }
  if (member.item.kind !== 'bytes') {
    throw new SignatureReject('profile-reject', 'Signature entry must be a byte sequence');
  }
  if (member.params.length > 0) {
    throw new SignatureReject('profile-reject', 'Signature entry parameters are not allowed');
  }
  if (member.item.value.length !== 64) {
    throw new SignatureReject('profile-reject', 'Signature must be raw R||S (64 bytes)');
  }
  return member.item.value;
}

/** RFC 9530 Content-Digest parser: single sha-256 byte sequence of 32 bytes. */
export function parseContentDigestHeader(header: string): Buffer | null {
  try {
    const parser = new SfvParser(header);
    const members = parser.parseDictionaryMember<SignatureMember>(() => {
      const item = parser.parseBareItem();
      const params = parser.parseParams();
      return { item, params };
    });
    parser.finish();
    if (members.length !== 1) return null;
    const [key, member] = members[0];
    if (key !== CONTENT_DIGEST_ALG) return null;
    if (member.item.kind !== 'bytes' || member.params.length > 0) return null;
    if (member.item.value.length !== 32) return null;
    return member.item.value;
  } catch {
    return null;
  }
}

// ---------- temporal / component / digest / base / verify ----------

/** Returns an error detail when the temporal window violates profile rule 3. */
export function checkTemporal(
  parsed: Pick<SigInputParsed, 'created' | 'expires'>,
  now: number,
): string | null {
  if (parsed.created > now + MAX_SKEW_SECONDS) return 'created is too far in the future';
  if (parsed.expires - parsed.created > MAX_WINDOW_SECONDS) return 'signature window exceeds 5 minutes';
  if (parsed.expires < now) return 'signature expired';
  return null;
}

export function validateCoveredComponents(components: string[], hasBody: boolean): void {
  const expected: readonly string[] = hasBody ? BODY_COMPONENTS : BODYLESS_COMPONENTS;
  if (components.length !== expected.length || components.some((c, i) => c !== expected[i])) {
    throw new SignatureReject(
      'profile-reject',
      `covered components must be exactly (${expected.map((c) => `"${c}"`).join(' ')})`,
    );
  }
}

export function getHeader(
  headers: Headers | Record<string, string | undefined>,
  name: string,
): string | null {
  if (headers instanceof Headers) return headers.get(name);
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && v !== undefined) return v;
  }
  return null;
}

/** Profile rule 6/7: recompute Content-Digest and content-length over the body. */
export function verifyBodyIntegrity(
  headers: Headers | Record<string, string | undefined>,
  body: Buffer,
): void {
  if (body.length === 0) return;
  const digestHeader = getHeader(headers, 'content-digest');
  if (digestHeader === null) {
    throw new SignatureReject('profile-reject', 'Content-Digest header required for requests with a body');
  }
  const lengthHeader = getHeader(headers, 'content-length');
  if (lengthHeader === null) {
    throw new SignatureReject('profile-reject', 'content-length header required for requests with a body');
  }
  if (lengthHeader.trim() !== String(body.length)) {
    throw new SignatureReject('digest-mismatch', 'content-length does not match body');
  }
  const expectedDigest = parseContentDigestHeader(digestHeader);
  if (!expectedDigest) {
    throw new SignatureReject('profile-reject', 'Content-Digest must be sha-256 byte sequence');
  }
  const actual = createHash('sha256').update(body).digest();
  if (!timingSafeEqual(actual, expectedDigest)) {
    throw new SignatureReject('digest-mismatch', 'Content-Digest does not match body');
  }
}

function targetUriFor(url: string, host: string): string {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new SignatureReject('profile-reject', 'unsupported request scheme');
  }
  return `${parsed.protocol}//${host}${parsed.pathname}${parsed.search}`;
}

/** Build the RFC 9421 signature base for a parsed request. */
export function buildRequestSignatureBase(
  parsed: SigInputParsed,
  input: {
    method: string;
    url: string;
    headers: Headers | Record<string, string | undefined>;
  },
): string {
  const headers = input.headers;
  const host = getHeader(headers, 'host') ?? new URL(input.url).host;
  const componentValue = (id: string): string => {
    switch (id) {
      case '@method':
        return input.method.toUpperCase();
      case '@target-uri':
        return targetUriFor(input.url, host);
      case 'host':
        return host;
      case 'content-digest': {
        const v = getHeader(headers, 'content-digest');
        if (v === null) throw new SignatureReject('profile-reject', 'missing content-digest header');
        return v.trim();
      }
      case 'content-length': {
        const v = getHeader(headers, 'content-length');
        if (v === null) throw new SignatureReject('profile-reject', 'missing content-length header');
        return v.trim();
      }
      default:
        throw new SignatureReject('profile-reject', `unsupported covered component ${id}`);
    }
  };
  const lines = parsed.components.map((id) => `"${id}": ${componentValue(id)}`);
  lines.push(`"@signature-params": ${parsed.serialized}`);
  return lines.join('\n');
}

/** Verify an ECDSA P-256 SHA-256 signature (raw R||S, 64 bytes) over the base. */
export function verifySignatureBase(base: string, signature: Buffer, publicKeyPem: string): boolean {
  try {
    const key = createPublicKey({ key: publicKeyPem.trim(), format: 'pem' });
    if (key.asymmetricKeyType !== 'ec') return false;
    return verify(
      'sha256',
      Buffer.from(base, 'utf8'),
      { key, dsaEncoding: 'ieee-p1363' },
      signature,
    );
  } catch {
    return false;
  }
}

export interface VerifySignedRequestInput {
  method: string;
  url: string;
  headers: Headers | Record<string, string | undefined>;
  body: Buffer;
  publicKeyPem: string;
  now?: number;
}

const fail = (reason: VerifyFailureReason, detail: string): VerifyResult => ({
  ok: false,
  reason,
  detail,
});

/** Full pure verification (no DB, no nonce consumption). Used by unit vectors and activation. */
export function verifySignedRequest(input: VerifySignedRequestInput): VerifyResult {
  try {
    const siRaw = getHeader(input.headers, 'signature-input');
    const sigRaw = getHeader(input.headers, 'signature');
    if (siRaw === null) return fail('missing-signature-input', 'Signature-Input header required');
    if (sigRaw === null) return fail('missing-signature', 'Signature header required');
    if (
      Buffer.byteLength(siRaw, 'utf8') > MAX_SIGNATURE_HEADER_BYTES ||
      Buffer.byteLength(sigRaw, 'utf8') > MAX_SIGNATURE_HEADER_BYTES
    ) {
      return fail('size-cap', 'signature headers exceed 2 KiB');
    }
    const parsed = parseSignatureInput(siRaw);
    const signature = parseSignatureHeader(sigRaw);
    const now = input.now ?? Math.floor(Date.now() / 1000);
    const temporal = checkTemporal(parsed, now);
    if (temporal) return fail('temporal-reject', temporal);
    validateCoveredComponents(parsed.components, input.body.length > 0);
    verifyBodyIntegrity(input.headers, input.body);
    const base = buildRequestSignatureBase(parsed, {
      method: input.method,
      url: input.url,
      headers: input.headers,
    });
    if (!verifySignatureBase(base, signature, input.publicKeyPem)) {
      return fail('verify-fail', 'signature does not verify under the provided key');
    }
    return {
      ok: true,
      keyId: parsed.keyid,
      nonce: parsed.nonce,
      created: parsed.created,
      expires: parsed.expires,
      components: parsed.components,
    };
  } catch (e) {
    if (e instanceof SignatureReject) return fail(e.reason, e.detail);
    return fail('malformed-sfv', e instanceof Error ? e.message : 'signature verification failed');
  }
}
