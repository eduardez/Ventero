# RFC 9421 profile — CervantesLabs node authentication

Status: **canonical contract**. Ventero (verifier) and Maritornes (signer) must
conform. This profile replaces client-certificate mTLS everywhere (ADR-0012
successor: see `0013-node-auth-rfc9421` in the infra decisions folder, local
copy). GitHub is the source of truth; this file is the single authority for the
wire format. Do not duplicate it — link here.

## Scope

Node-to-Ventero authenticated API calls:

- `POST /api/v1/node/heartbeat`
- `PUT  /api/v1/node/inventory`
- `GET  /api/v1/node/reconcile`
- `POST /api/v1/attempts/{id}/events`
- `POST /api/v1/attempts/{id}/finish`
- `POST /api/v1/attempts/{id}/artifacts`

Enrollment bootstrap (`/api/v1/enroll/*`) is unauthenticated by design
(single-use code + manual approval + proof-of-possession at activation).

## Cryptography

| Item | Value |
|---|---|
| Key | ECDSA P-256 (`secp256r1`), SPKI PEM |
| Signature alg | `ecdsa-p256-sha256` (RFC 9421 §7) — SHA-256 digest, **raw R‖S** signature bytes (64 octets), never DER-truncated form |
| Content-Digest | RFC 9530, algorithm `sha-256` **only** |
| Key fingerprint | lowercase hex SHA-256 of the DER SubjectPublicKeyInfo — the `keyid` |
| TLS | server certificate validation always on (rustls / platform); never disabled |

## Signing format

Signature params (RFC 8941 dictionary, single entry, label **`sig1`**):

```
Signature-Input: sig1=("@method" "@target-uri" "host" "content-digest" "content-length");created=1730000000;expires=1730000300;nonce="base64url-16B";keyid="<64-hex-fingerprint>";alg="ecdsa-p256-sha256"
Signature: sig1=:base64(R||S):
```

Rules:

1. **Covered components, ordered, exact**:
   - Requests with a body: `@method`, `@target-uri`, `host`,
     `content-digest`, `content-length`, then `@signature-params`.
   - Bodyless requests (GET): `@method`, `@target-uri`, `host`, then
     `@signature-params`. `content-digest`/`content-length` must not appear.
2. `alg` param is **required** and must be exactly `ecdsa-p256-sha256`.
   `tag` is not used.
3. `created`/`expires`: unix seconds. Server window: reject if
   `created > now + 60` (clock skew) or `expires` missing or
   `expires - created > 300` or `expires < now`. Max window 5 minutes.
4. `nonce`: 16 random bytes, base64url (RFC 8941 `byte-seq`? no — a bare
   string token; see vectors). Unique per (keyid) across all requests, ever;
   single-use, stored server-side in Postgres, atomic consumption. Separate
   from business idempotency keys (which remain request-scoped and are NOT
   covered by this profile).
5. `keyid` = fingerprint of the signing key. Server resolves
   `keyid -> node_credentials.key_fingerprint`; unknown/revoked → 403. Identity
   comes **only** from the verified key; `X-Node-Id`, node names in body, or
   any proxy header are never trusted.
6. `Content-Digest: sha-256=:base64(bodyhash):` — server recomputes over the
   raw request body; mismatch → 401. Required whenever the request has a body
  (including empty body? no — empty bodies are sent as bodyless requests).
7. `@target-uri` is the absolute URI. When behind Cloudflare Tunnel the public
   scheme/host is what the node sent; Ventero must verify against the
   **original request URI as received** (host header + path + query), not an
   internal service name. Nodes therefore sign the public URL they dial
   (`nodes.<domain>/api/v1/...`). Ventero compares `@target-uri` to
   `https?://<Host><url.pathname><url.search>` of the incoming request;
   mismatch → 401.
8. `host` covered component = value of the `Host` header as received.
9. Multiple signatures in one request are rejected (single `sig1` entry only).
10. Structured-field parsing: RFC 8941 strict. Unknown params in
    `@signature-params` → reject. Duplicate component identifiers → reject.
    Component identifiers are case-sensitive and must match exactly the list
    above (order included) for the request class.

## Server behavior (Ventero)

Verification order (fail closed at each step, 401 malformed / 403 identity):

1. Size caps before parsing: `Signature-Input`/`Signature` ≤ 2 KiB each,
   body ≤ existing per-endpoint limits.
2. Parse `Signature-Input` (strict sfv dictionary, one entry, params per rules
   2–4) and `Signature` (one byte-seq).
3. Resolve `keyid` → credential row: unknown → 403; `revoked_at` set → 403;
   key state inactive → 403.
4. Temporal window check (rule 3).
5. Consume nonce atomically:
   `INSERT INTO node_request_nonces(nonce, key_fingerprint, expires_at) … ON
   CONFLICT (nonce) DO NOTHING` — zero rows inserted → replay → 403.
   Multi-replica safe (Postgres unique). Lazy-delete expired rows.
6. Recompute `Content-Digest` and `content-length` over the received body.
7. Build the signature base exactly as the profile list; verify with the
   stored SPKI (WebCrypto `subtle.verify` with raw R‖S, or node:crypto with
   DER re-encoding). Invalid → 401.
8. Only then dispatch to the endpoint handler with the resolved
   `NodeIdentity`.

## Enrollment (possession proof, replaces CSR)

1. `POST /api/v1/enroll/start` — body `{ key_fingerprint, hostname, gpu_count,
   node_name }` (unchanged shape; fingerprint now of the static P-256 SPKI).
2. Admin approves (existing flow).
3. `POST /api/v1/enroll/activate` — **signed like any node request** with the
   same key, keyid = the fingerprint from step 1, plus body
   `{ enroll_code, public_key_pem }`. Ventero verifies the signature against
   the *provided* `public_key_pem`, checks SHA-256(SPKI DER) == `keyid` ==
   `enroll_sessions.key_fingerprint`, checks the nonce, then persists the
   credential row (`key_fingerprint`, `public_key_pem`, no cert columns).
   Consumes the code transactionally. Proof-of-possession is the signature
   itself; no server-side challenge storage.
4. Key rotation: `POST /api/v1/node/rotate-key` — signed with the **old** key,
   body `{ new_public_key_pem }`; server inserts the new credential row bound
   to the same worker, marks old credential `superseded_at` (7-day overlap,
   then revoked). New key becomes active immediately after the signed call.

Legacy mTLS (Client-Cert headers, `enroll/csr`, `node/renew`, CA env vars) is
removed in the same change set; no bypass path remains.

## Test vectors

`vectors.json` (next to this file) is generated by
`generate-vectors.mjs` (node:crypto, no deps). Cases:

| id | expectation |
|---|---|
| `valid-post-body` | verify OK |
| `valid-get-bodyless` | verify OK |
| `tampered-body` | digest mismatch → reject |
| `tampered-signature` | verify fails |
| `wrong-key` | signature does not verify under declared keyid key |
| `expired-window` | temporal reject (server logic) |
| `missing-content-digest` | profile reject |
| `malformed-sfv` | parser reject |

Each case carries every intermediate (content-digest, signature-input, base,
signature) so Rust and TS can assert byte-exact parsing and verification.
Limitation: ECDSA is randomized, so signers are validated by
sign→self-verify roundtrip plus shared-vector verification; true live
cross-binary interop (Rust sign → TS verify) runs in the integration job, not
in unit fixtures.

## Compatibility matrix

Ventero and Maritornes versions implementing this profile are
RFC9421-P256-v1. A signer of version v1 works only against verifiers v1.
Breaking profile changes bump the profile version and the credential rows gain
a `profile` column value.
