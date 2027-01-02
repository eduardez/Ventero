#!/usr/bin/env bun
/**
 * RFC 9421 node-auth E2E harness (§15).
 *
 * Runs real Ventero modules + Postgres and the real Maritornes binary over HTTP.
 * Phases: A shared vectors, B node enroll/sign/api, D policy/revocation/restart,
 * C lab dispatch (only with E2E_LAB_E2E=true + lab evidence/credentials).
 *
 * Run:  bun scripts/rfc9421-e2e.mjs        (inside Ventero) or
 *       bun workspace/scripts/rfc9421-e2e.mjs (QuijoteResearch workspace)
 * Env:  APP_ENV=development; DATABASE_URL must be localhost/127.0.0.1
 *       (fallback: docker inspect ventero-pg-integration). Overrides:
 *       E2E_VENTERO_DIR, E2E_WORKSPACE, E2E_MARITORNES_DIR, E2E_MARITORNES_BIN,
 *       E2E_LAB_DIR, E2E_EVIDENCE_DIR, E2E_RESULTS_PATH, E2E_CI=true.
 *       Never prints secrets.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, generateKeyPairSync, sign as cryptoSign, createPublicKey } from 'node:crypto';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const IN_VENTERO = fs.existsSync(path.join(SCRIPT_DIR, '..', 'contracts/rfc9421/vectors.json'));
const VENTERO = path.resolve(process.env.E2E_VENTERO_DIR ?? (IN_VENTERO ? path.join(SCRIPT_DIR, '..') : path.join(SCRIPT_DIR, '../../ventero')));
const WORKSPACE = path.resolve(process.env.E2E_WORKSPACE ?? (IN_VENTERO ? path.join(VENTERO, '..') : path.join(SCRIPT_DIR, '..')));
const MARITORNES = path.resolve(process.env.E2E_MARITORNES_DIR ?? path.join(path.dirname(VENTERO), 'Maritornes'));
const MARITORNES_BIN = path.resolve(process.env.E2E_MARITORNES_BIN ?? path.join(MARITORNES, 'rust/target/debug/maritornes'));
const LAB = path.resolve(process.env.E2E_LAB_DIR ?? path.join(WORKSPACE, 'temporal-israfel/install'));
const EVIDENCE = path.resolve(process.env.E2E_EVIDENCE_DIR ?? path.join(WORKSPACE, 'temporal-israfel/evidence'));
const PORT = 18300;
const BASE = `http://127.0.0.1:${PORT}`;
const RESULTS_PATH = path.resolve(process.env.E2E_RESULTS_PATH ?? path.join(WORKSPACE, 'e2e-results.json'));
const GPU_UUID = 'GPU-2f04db98-3d91-4a89-619a-0842a31055c7';
const LAB_QUEUE = 'ventero-lab-4b6d2f3a2d';
const HOSTNAME = `e2e-node-${Date.now()}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rfc9421-e2e-'));
const GATE = process.env.E2E_LAB_E2E === 'true'; // full real ClearML run is opt-in via flag
const CI_MODE = process.env.E2E_CI === 'true'; // hosted CI: no docker, GPU, lab network
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const syntheticId = (n) => String(1000000000000000n + BigInt(n));

// ---------------------------------------------------------------- env loading

function loadEnvFile(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

if ((process.env.APP_ENV ?? '').trim().toLowerCase() === 'production') {
  throw new Error('E2E harness refuses APP_ENV=production');
}
function resolveDatabaseUrl() {
  const given = (process.env.DATABASE_URL ?? '').trim();
  if (given) {
    let parsed;
    try { parsed = new URL(given); } catch { throw new Error('DATABASE_URL is not a valid URL'); }
    if (!LOCAL_HOSTS.has(parsed.hostname)) {
      throw new Error(`refusing non-local DATABASE_URL host ${parsed.hostname}; E2E requires localhost/127.0.0.1`);
    }
    return given;
  }
  const pgPassOut = spawnSync('docker', ['inspect', 'ventero-pg-integration', '--format', '{{range .Config.Env}}{{println .}}{{end}}'], { encoding: 'utf8' });
  const PG_PASS = /POSTGRES_PASSWORD=(.*)/.exec(pgPassOut.status === 0 ? pgPassOut.stdout || '' : '')?.[1]?.trim();
  if (!PG_PASS) throw new Error('DATABASE_URL is unset and docker inspect ventero-pg-integration failed');
  return `postgresql://ventero:${PG_PASS}@127.0.0.1:55432/ventero`;
}
const venteroEnv = loadEnvFile(path.join(VENTERO, '.env'));
const DATABASE_URL = resolveDatabaseUrl();
const pickEnv = (key, fallback) => venteroEnv[key] ?? process.env[key] ?? fallback;

const baseEnv = {
  ...process.env,
  APP_ENV: 'development',
  DATABASE_URL,
  CLEARML_API_HOST: pickEnv('CLEARML_API_HOST', 'http://127.0.0.1:9'),
  CLEARML_API_ACCESS_KEY: pickEnv('CLEARML_API_ACCESS_KEY', 'e2e-placeholder-access'),
  CLEARML_API_SECRET_KEY: pickEnv('CLEARML_API_SECRET_KEY', 'e2e-placeholder-secret'),
  SECRET_KEY: pickEnv('SECRET_KEY', 'e2e-harness-secret'),
  DISCORD_INTERACTIONS_ENABLED: 'true',
  DISCORD_SUBMISSIONS_ENABLED: 'true',
  DISCORD_BOT_TOKEN: pickEnv('DISCORD_BOT_TOKEN', 'e2e-mock-token'),
  DISCORD_GUILD_ID: pickEnv('DISCORD_GUILD_ID', syntheticId(1)),
  DISCORD_ROLE_ADMIN: pickEnv('DISCORD_ROLE_ADMIN', syntheticId(3)),
  DISCORD_ROLE_RESEARCHER: pickEnv('DISCORD_ROLE_RESEARCHER', syntheticId(4)),
  DISCORD_ALLOWED_CHANNEL_IDS: pickEnv('DISCORD_ALLOWED_CHANNEL_IDS', syntheticId(2)),
  DISCORD_CLIENT_ID: pickEnv('DISCORD_CLIENT_ID', syntheticId(5)),
  DISCORD_PUBLIC_KEY: pickEnv('DISCORD_PUBLIC_KEY', '0'.repeat(64)),
  DISCORD_CLIENT_SECRET: pickEnv('DISCORD_CLIENT_SECRET', 'e2e'),
  DISCORD_OAUTH_REDIRECT_URI: pickEnv('DISCORD_OAUTH_REDIRECT_URI', 'http://localhost/cb'),
  VENTERO_EXECUTION_MODE: 'clearml',
  VENTERO_RUNS_DISPATCH_ENABLED: 'true',
  VENTERO_DISABLE_SCHEDULER: '1',
  GITHUB_APP_ID: '6498126',
  GITHUB_APP_PRIVATE_KEY_PATH: path.join(os.homedir(), '.config/quijote/ventero-github-app.pem'),
  GITHUB_APP_INSTALLATION_ID: '200265250',
};
process.env = baseEnv;

// ---------------------------------------------------------------- results

const results = [];
function record(id, name, cls, evidence) {
  results.push({ id, name, class: cls, evidence });
  const tag = cls.padEnd(10);
  console.log(`  [${tag}] ${id} ${name}${evidence ? ` — ${evidence}` : ''}`);
}
function section(t) { console.log(`\n=== ${t} ===`); }

// ---------------------------------------------------------------- Ventero modules
// Real modules, loaded through Ventero's own tsconfig alias resolution ($lib).

let V;
async function loadVentero() {
  const req = (p) => import(path.join(VENTERO, p));
  V = {
    db: await req('src/lib/server/db.ts'),
    nodes: await req('src/lib/server/nodes/service.ts'),
    sig: await req('src/lib/server/nodes/signature.ts'),
    auth: await req('src/lib/server/nodes/auth.ts'),
    reconcile: await req('src/lib/server/workers/reconcile.ts'),
    runs: await req('src/lib/server/runs/service.ts'),
    runPolicy: await req('src/lib/server/runs/policy.ts'),
    delivery: await req('src/lib/server/runs/delivery.ts'),
    config: await req('src/lib/server/runs/config.ts'),
    clearmlClient: await req('src/lib/server/clearml/client.ts'),
    clearmlTasks: await req('src/lib/server/clearml/tasks.ts'),
    clearmlQueues: await req('src/lib/server/clearml/queues.ts'),
    schema: await req('src/lib/db/schema.ts'),
    drizzle: await req('node_modules/drizzle-orm/index.js'),
  };
}

// ---------------------------------------------------------------- HTTP server (real SvelteKit handlers)

let serverProc = null;
const serverLog = [];
function startVenteroServer() {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['build/index.js'], {
      cwd: VENTERO,
      env: { ...baseEnv, PORT: String(PORT), HOST: '127.0.0.1', ORIGIN: BASE, PROTOCOL_HEADER: '', HOST_HEADER: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    serverProc = child;
    let out = '';
    const onData = (d) => {
      out += d.toString();
      if (out.includes('Listening on')) resolve(child);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (d) => { out += d.toString(); serverLog.push(d.toString()); });
    child.on('exit', (code) => { globalThis.__venteroExit = code; reject(new Error(`ventero server exited ${code}: ${out.slice(-500)}`)); });
    setTimeout(async () => {
      try { const r = await fetch(`${BASE}/api/v1/health/live`); if (r.ok) resolve(child); } catch {}
      reject(new Error(`ventero server not ready: ${out.slice(-500)}`));
    }, 15000);
  });
}

async function waitFor(fn, ms = 15000, step = 100) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { const r = await fn(); if (r) return r; last = null; } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, step));
  }
  throw new Error(`timeout waiting${last ? `: ${last.message}` : ''}`);
}

// ---------------------------------------------------------------- RFC 9421 request signer (node:crypto, mirrors contract)
function signNodeRequest(privateKeyPem, fingerprint, method, url, body, opts = {}) {
  const u = new URL(url);
  const host = u.host;
  const bodyBuf = body == null ? Buffer.alloc(0) : Buffer.from(body);
  const hasBody = bodyBuf.length > 0 || opts.forceBody;
  const now = Math.floor(Date.now() / 1000);
  const created = opts.created ?? now;
  const expires = opts.expires ?? created + 300;
  const nonce = opts.nonce ?? randomBytes(16).toString('base64url');
  const headers = { host };
  const components = ['@method', '@target-uri', 'host'];
  if (hasBody) {
    headers['content-digest'] = `sha-256=:${createHash('sha256').update(bodyBuf).digest('base64')}:`;
    headers['content-length'] = String(bodyBuf.length);
    components.push('content-digest', 'content-length');
  }
  const serialized = `(${components.map((c) => `"${c}"`).join(' ')});created=${created};expires=${expires};nonce="${nonce}";keyid="${fingerprint}";alg="ecdsa-p256-sha256"`;
  const lines = components.map((c) => {
    if (c === '@method') return `"@method": ${method.toUpperCase()}`;
    if (c === '@target-uri') return `"@target-uri": ${u.origin}${u.pathname}${u.search}`;
    if (c === 'host') return `"host": ${host}`;
    return `"${c}": ${headers[c]}`;
  });
  lines.push(`"@signature-params": ${serialized}`);
  const sig = cryptoSign('sha256', Buffer.from(lines.join('\n')), { key: privateKeyPem, dsaEncoding: 'ieee-p1363' }).toString('base64');
  headers['signature-input'] = `sig1=${serialized}`;
  headers['signature'] = `sig1=:${sig}:`;
  return { headers, body: hasBody ? bodyBuf : undefined };
}

async function signedFetch(privateKeyPem, fingerprint, method, url, bodyObj, opts = {}) {
  const body = bodyObj == null ? null : JSON.stringify(bodyObj);
  const { headers, body: bodyBuf } = signNodeRequest(privateKeyPem, fingerprint, method, url, body, opts);
  const res = await fetch(url, {
    method,
    headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: bodyBuf,
  });
  const text = await res.text();
  let json; try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, json, text };
}

// ---------------------------------------------------------------- helpers

function fpOfPem(pem) {
  const fp = V.sig.keyFingerprintFromPem(pem);
  if (fp) return fp;
  // identity/key.pem is a private key: derive the SPKI and hash it.
  const pub = createPublicKey(pem).export({ type: 'spki', format: 'pem' }).toString();
  return V.sig.keyFingerprintFromPem(pub);
}
function readKeyPem(p) { return fs.readFileSync(p, 'utf8'); }

function maritornes(args, { cfg, timeout = 60000, env = {} } = {}) {
  const res = spawnSync(MARITORNES_BIN, ['--config', cfg, ...args], {
    env: { ...baseEnv, ...env },
    encoding: 'utf8',
    timeout,
  });
  return { code: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function writeCfg(file, { serverUrl, nodeName, stateDir, clearml = false, extraClearml = '' }) {
  const clearmlBlock = clearml
    ? `
[clearml]
enabled = true
config_dir = "${path.join(LAB, 'config/maritornes')}"
venv_dir = "${path.join(LAB, 'venv')}"
agent_config = "${path.join(LAB, 'config/maritornes/clearml.conf')}"
agent_version = "4.0.19"
queue = "${LAB_QUEUE}"
allowed_queues = ["${LAB_QUEUE}"]
gpu_uuid = "${GPU_UUID}"
image_ref = "ventero-lab-offline@sha256:f6ff2c40e0586c14089c06310a747a516754b52d114e49f10b1bf895796a7f29"
standalone = true
code_dir = "/"
code_revision = "4b6d2f3a2d6c523055beceb3d2656f46fbee3db3"
python3 = "/usr/bin/python3.7"
python = "python3"
max_cpus = 0
max_memory_mb = 3072
pids_limit = 256
podman_bin = "/usr/bin/podman"
docker_shim = "${path.join(LAB, 'state/bin/docker')}"
${extraClearml}`.replace('python3 = "/usr/bin/python3.7"', 'python3 = "/usr/bin/python3.13"')
    : `
[clearml]
enabled = false
`;
  fs.writeFileSync(file, `server_url = "${serverUrl}"\nnode_name = "${nodeName}"\nstate_dir = "${stateDir}"\n[policy]\ntimezone = "UTC"\nmax_observation_age_secs = 120\n${clearmlBlock}`);
  return file;
}

function approveViaService(code, approver = 'e2e-approver') {
  const script = `
    import { approveEnrollment } from '$lib/server/nodes/service';
    import { closePool } from '$lib/server/db';
    const r = await approveEnrollment(process.argv[1], process.argv[2], { trust_profile: 'TRUSTED_SMOKE', gpu_type: 'nvidia', gpu_memory_gb: 4 });
    console.log(JSON.stringify(r));
    await closePool();
  `;
  const res = spawnSync('bun', ['-e', script, code, approver], { cwd: VENTERO, env: baseEnv, encoding: 'utf8', timeout: 30000 });
  if (res.status !== 0) throw new Error(`approve failed: ${res.stderr?.slice(-400)}`);
  return JSON.parse(res.stdout.trim().split('\n').pop());
}

const db = {
  async q(sql, params) {
    const { Client } = await import('pg');
    const c = new Client({ connectionString: DATABASE_URL });
    await c.connect();
    try { return (await c.query(sql, params)).rows; } finally { await c.end(); }
  },
};

// ---------------------------------------------------------------- phases

async function phaseA() {
  section('Phase A — RFC 9421 shared vectors through real verifier');
  const vectors = JSON.parse(fs.readFileSync(path.join(VENTERO, 'contracts/rfc9421/vectors.json'), 'utf8'));
  const cases = vectors.cases;
  const nowRef = vectors.now_reference;
  const expectations = {
    'verify-ok': (r) => r.ok === true,
    'digest-mismatch': (r) => r.ok === false && r.reason === 'digest-mismatch',
    'verify-fail': (r) => r.ok === false && r.reason === 'verify-fail',
    'temporal-reject': (r) => r.ok === false && r.reason === 'temporal-reject',
    'profile-reject': (r) => r.ok === false && r.reason === 'profile-reject',
    'reject': (r) => r.ok === false,
  };
  let allOk = true;
  for (const c of cases) {
    const body = c.body_b64 ? Buffer.from(c.body_b64, 'base64') : Buffer.alloc(0);
    const headers = { host: c.host, ...c.headers };
    const now = c.expect === 'temporal-reject' ? nowRef : 1730000100;
    const res = V.sig.verifySignedRequest({ method: c.method, url: c.uri, headers, body, publicKeyPem: c.public_key_pem, now });
    const ok = expectations[c.expect]?.(res) ?? false;
    if (!ok) allOk = false;
    record(`A-${c.id}`, `vector ${c.id} → ${c.expect}`, ok ? 'PASS-REAL' : 'FAIL', ok ? `reason=${res.ok ? 'ok' : res.reason}` : `got ${JSON.stringify(res).slice(0, 200)}`);
  }
  // Byte-exact base reproduction for verify-ok vectors
  for (const c of cases.filter((x) => x.expect === 'verify-ok' && x.signature_base)) {
    const parsed = V.sig.parseSignatureInput(c.headers['signature-input']);
    const base = V.sig.buildRequestSignatureBase(parsed, { method: c.method, url: c.uri, headers: { host: c.host, ...c.headers } });
    const ok = base === c.signature_base;
    if (!ok) allOk = false;
    record(`A-base-${c.id}`, `signature base byte-exact for ${c.id}`, ok ? 'PASS-REAL' : 'FAIL', ok ? 'exact' : 'differs');
  }
  return allOk;
}

async function phaseB() {
  section('Phase B — Maritornes binary enrollment + signed node API over real Ventero HTTP');
  await startVenteroServer();
  record('B-00', 'Ventero adapter-node starts on 127.0.0.1:18300', 'PASS-REAL', `/api/v1/health/live 200`);

  const stateDir = path.join(TMP, 'state');
  const cfg = writeCfg(path.join(TMP, 'node.toml'), { serverUrl: `${BASE}/api/v1`, nodeName: HOSTNAME, stateDir });

  // Enroll: start the process, read the enrollment code, approve through the service.
  const child = spawn(MARITORNES_BIN, ['--config', cfg, 'enroll', '--wait', '45', '--hostname', HOSTNAME], {
    env: baseEnv, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let enrollOut = '';
  child.stdout.on('data', (d) => { enrollOut += d.toString(); });
  child.stderr.on('data', (d) => { enrollOut += d.toString(); });
  const code = await waitFor(async () => {
    const m = /Enrollment code: ([A-Z0-9]+)/.exec(enrollOut);
    return m ? m[1] : null;
  }, 15000, 100);
  const approved = approveViaService(code);
  const exitCode = await new Promise((res) => { child.on('exit', res); setTimeout(() => res('timeout'), 45000); });
  record('B-01', 'Maritornes enroll → approve → signed /enroll/activate', exitCode === 0 ? 'PASS-REAL' : 'FAIL', `exit=${exitCode}; worker=${approved.worker_id?.slice(0, 8)}`);

  const keyPem = readKeyPem(path.join(stateDir, 'identity/key.pem'));
  const fp = fpOfPem(keyPem);
  const creds = await db.q('select key_fingerprint, public_key_pem, superseded_at, revoked_at from node_credentials where worker_id=$1', [approved.worker_id]);
  record('B-02', 'node_credentials row matches local key fingerprint', creds.length === 1 && creds[0].key_fingerprint === fp ? 'PASS-REAL' : 'FAIL', `fp=${fp.slice(0, 12)}… rows=${creds.length}`);

  // Node binding (fix PR #32)
  const workerRow = await db.q('select id, name, node_id, state, local_state from workers where id=$1', [approved.worker_id]);
  const nodeId = workerRow[0]?.node_id;
  const nodeRow = nodeId ? await db.q('select id, name, state from nodes where id=$1', [nodeId]) : [];
  record('B-03', 'approveEnrollment binds worker to physical node (nodes row + worker.node_id)', Boolean(nodeId && nodeRow[0]?.name === HOSTNAME) ? 'PASS-REAL' : 'FAIL', nodeRow[0] ? `node=${nodeRow[0].name}/${nodeRow[0].state}` : 'no node row');

  record('B-04', 'approved+activated worker row state', workerRow[0]?.state === 'AVAILABLE' ? 'PASS-REAL' : 'FAIL', `state=${workerRow[0]?.state} (activation moves PENDING_APPROVAL→AVAILABLE; local consent pause is reported via heartbeat)`);

  // Verifier direct checks with the real signed request path
  const heart = await signedFetch(keyPem, fp, 'POST', `${BASE}/api/v1/node/heartbeat`, {
    local_state: 'PAUSED', capacity: { paused: true, draining: false, accelerators: [] },
  });
  const wAfterHeart = await db.q('select state, local_state from workers where id=$1', [approved.worker_id]);
  record('B-05', 'signed POST /node/heartbeat accepted, mirrors local_state=PAUSED to Ventero', heart.status === 200 && wAfterHeart[0]?.local_state === 'PAUSED' ? 'PASS-REAL' : 'FAIL', `status=${heart.status} local_state=${wAfterHeart[0]?.local_state}`);

  // Replay same signed request: exact headers + body → 403 replayed nonce
  const replayReq = signNodeRequest(keyPem, fp, 'POST', `${BASE}/api/v1/node/heartbeat`, JSON.stringify({ local_state: 'PAUSED', capacity: { paused: true, draining: false, accelerators: [] } }));
  const firstSend = await fetch(`${BASE}/api/v1/node/heartbeat`, { method: 'POST', headers: { ...replayReq.headers, 'content-type': 'application/json' }, body: replayReq.body });
  const secondSend = await fetch(`${BASE}/api/v1/node/heartbeat`, { method: 'POST', headers: { ...replayReq.headers, 'content-type': 'application/json' }, body: replayReq.body });
  const secondBody = await secondSend.text();
  record('B-06', 'replayed signed request rejected (same nonce)', firstSend.status === 200 && secondSend.status === 403 && /replay/i.test(secondBody) ? 'PASS-REAL' : 'FAIL', `first=${firstSend.status} replay=${secondSend.status} ${secondBody.slice(0, 60)}`);

  // Unknown keyid → 403
  const { privateKey: fakeKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const fakePem = fakeKey.export({ type: 'pkcs8', format: 'pem' });
  const fakeFp = fpOfPem(fakePem);
  const unknown = await signedFetch(fakePem, fakeFp, 'POST', `${BASE}/api/v1/node/heartbeat`, { local_state: 'PAUSED' });
  record('B-07', 'unknown keyid rejected (403)', unknown.status === 403 ? 'PASS-REAL' : 'FAIL', `status=${unknown.status} ${unknown.text.slice(0, 60)}`);

  // Tampered body/digest → 401
  const good = signNodeRequest(keyPem, fp, 'POST', `${BASE}/api/v1/node/heartbeat`, JSON.stringify({ local_state: 'PAUSED' }));
  const tampered = await fetch(`${BASE}/api/v1/node/heartbeat`, { method: 'POST', headers: { ...good.headers, 'content-type': 'application/json' }, body: JSON.stringify({ local_state: 'AVAILABLE' }) });
  record('B-08', 'tampered body (digest mismatch) rejected (401)', tampered.status === 401 ? 'PASS-REAL' : 'FAIL', `status=${tampered.status}`);

  // Expired window rejected (created -400s)
  const nowS = Math.floor(Date.now() / 1000);
  const expired = await signedFetch(keyPem, fp, 'POST', `${BASE}/api/v1/node/heartbeat`, { local_state: 'PAUSED' }, { created: nowS - 400, expires: nowS - 100 });
  record('B-09', 'expired signature window rejected (401/403)', [401, 403].includes(expired.status) ? 'PASS-REAL' : 'FAIL', `status=${expired.status} ${expired.text.slice(0, 60)}`);

  // Missing signature header → 401
  const unsigned = await fetch(`${BASE}/api/v1/node/heartbeat`, { method: 'POST', headers: { 'content-type': 'application/json', host: `127.0.0.1:${PORT}` }, body: JSON.stringify({ local_state: 'PAUSED' }) });
  record('B-10', 'unsigned request rejected (401)', unsigned.status === 401 ? 'PASS-REAL' : 'FAIL', `status=${unsigned.status}`);

  // Inventory push via real binary (once): uses p256 signer end-to-end + GPU UUID
  const once = maritornes(['once', '--json'], { cfg });
  let onceJson = null; try { onceJson = JSON.parse(once.stdout); } catch {}
  const invOk = once.code === 0 && onceJson?.availability;
  record('B-11', 'maritornes once pushes heartbeat + inventory (real binary → signed HTTP)', invOk ? 'PASS-REAL' : 'FAIL', `exit=${once.code} availability=${JSON.stringify(onceJson?.availability ?? null).slice(0, 120)}`);

  // Local GPU host: real Maritornes push must populate gpu_devices for the GTX
  // 1050 UUID. Hosted CI has no GPU: prove the same signed PUT path with a
  // synthetic accelerator (revision 2, since `once` already pushed revision 1).
  const hasGpu = spawnSync('nvidia-smi', ['--query-gpu=uuid', '--format=csv,noheader'], { encoding: 'utf8' }).status === 0;
  const invUuid = hasGpu ? GPU_UUID : 'GPU-e2e-ci-synthetic';
  if (!hasGpu) {
    const seedInv = await signedFetch(keyPem, fp, 'PUT', `${BASE}/api/v1/node/inventory`, {
      revision: 2,
      accelerators: [{ uuid: invUuid, model: 'CI synthetic GPU', vram_mb: 4096 }],
    });
    if (seedInv.status !== 200) record('B-12', 'synthetic inventory PUT accepted', 'FAIL', `status=${seedInv.status} ${seedInv.text.slice(0, 80)}`);
  }
  const gpuRows = nodeId ? await db.q('select uuid, model, memory_mb, state from gpu_devices where uuid=$1', [invUuid]) : [];
  const cap = await V.reconcile.approvedCapacity();
  record('B-12', hasGpu ? 'inventory PUT populates gpu_devices (GTX 1050 uuid) and approvedCapacity counts it' : 'signed inventory PUT populates gpu_devices (CI synthetic accelerator) and approvedCapacity counts it', gpuRows.length === 1 && cap.devices >= 1 && cap.total_mb >= 4096 ? 'PASS-REAL' : 'FAIL', `gpu_devices=${gpuRows.length} model=${gpuRows[0]?.model} cap=${cap.devices}dev/${cap.total_mb}MB`);

  // Reconcile GET signed
  const rec = await signedFetch(keyPem, fp, 'GET', `${BASE}/api/v1/node/reconcile`);
  record('B-13', 'signed GET /node/reconcile accepted', rec.status === 200 && rec.json?.scheduler === 'clearml' ? 'PASS-REAL' : 'FAIL', `status=${rec.status}`);

  // Inventory revision monotonic: resend same/lower revision → 409
  const inv = await signedFetch(keyPem, fp, 'PUT', `${BASE}/api/v1/node/inventory`, { revision: 1, accelerators: [{ uuid: invUuid, model: 'NVIDIA GeForce GTX 1050', vram_mb: 4096 }] });
  record('B-14', 'non-increasing inventory revision rejected (409)', inv.status === 409 ? 'PASS-REAL' : 'FAIL', `status=${inv.status} ${inv.text.slice(0, 60)}`);

  // Key rotation through real binary
  const rot = maritornes(['rotate-key'], { cfg });
  const newPem = readKeyPem(path.join(stateDir, 'identity/key.pem'));
  const newFp = fpOfPem(newPem);
  const credRows = await db.q('select key_fingerprint, superseded_at, revoked_at from node_credentials where worker_id=$1 order by created_at', [approved.worker_id]);
  const oldCred = credRows.find((r) => r.key_fingerprint === fp);
  const newCred = credRows.find((r) => r.key_fingerprint === newFp);
  record('B-15', 'maritornes rotate-key → new credential active, old superseded', rot.code === 0 && Boolean(newCred) && Boolean(oldCred?.superseded_at) && !oldCred?.revoked_at ? 'PASS-REAL' : 'FAIL', `exit=${rot.code} newFp=${newFp.slice(0, 12)}… oldSuperseded=${Boolean(oldCred?.superseded_at)}`);

  const signedNew = await signedFetch(newPem, newFp, 'POST', `${BASE}/api/v1/node/heartbeat`, { local_state: 'PAUSED' });
  record('B-16', 'request signed with rotated key accepted', signedNew.status === 200 ? 'PASS-REAL' : 'FAIL', `status=${signedNew.status}`);

  // Old key during 7-day overlap still accepted by design; assert explicitly.
  const signedOld = await signedFetch(keyPem, fp, 'POST', `${BASE}/api/v1/node/heartbeat`, { local_state: 'PAUSED' });
  record('B-17', 'old key still accepted during overlap window (by contract)', signedOld.status === 200 ? 'PASS-REAL' : 'FAIL', `status=${signedOld.status}`);

  return { cfg, stateDir, workerId: approved.worker_id, nodeId, keyPem, fp, newPem, newFp };
}

async function phaseD(phaseB) {
  section('Phase D — revoke, re-enroll idempotency, failure semantics, PG reconnect');
  const { cfg, stateDir, workerId, nodeId, keyPem, fp, newPem, newFp } = phaseB;

  // Fresh CI DB: when this harness's Discord IDs have no binding, seed a
  // self-contained profile, project and artifact. Rows are removed in finally.
  const guildId = baseEnv.DISCORD_GUILD_ID;
  const channelId = (baseEnv.DISCORD_ALLOWED_CHANNEL_IDS || '').split(',')[0]?.trim();
  const adminRole = baseEnv.DISCORD_ROLE_ADMIN;
  const researcherRole = baseEnv.DISCORD_ROLE_RESEARCHER;
  if (CI_MODE && !(await V.config.loadRunProfiles()).some((p) => p.name === 'lab-smoke')) {
    const headSha = '4b6d2f3a2d6c523055beceb3d2656f46fbee3db3';
    const imageDigest = 'sha256:f6ff2c40e0586c14089c06310a747a516754b52d114e49f10b1bf895796a7f29';
    const profile = {
      name: 'e2e-ci-smoke', version: '1.0.0', repositoryId: '1520761492', githubInstallationId: '200265250',
      image: 'ventero-lab-offline', imageDigest, codeRevision: headSha, entrypoint: 'app/train.py',
      dataset: 'synthetic-grid', evaluationContract: 'sandbox-smoke-v1',
      resources: { cpu: 2, ram_gb: 3, gpu: 1 }, maxRuntimeMinutes: 5, gpuClass: 'e2e-ci',
      clearMlQueue: LAB_QUEUE, executionMode: 'clearml', primaryMetric: 'eval_loss', metricComparable: false,
    };
    await db.q(`insert into config_revisions (config_key, value, version, applied_by) values ('runs.profiles', $1::jsonb, 'e2e-ci-smoke-1.0.0', 'e2e-ci')`, [JSON.stringify({ profiles: [profile] })]);
    await db.q(`insert into config_revisions (config_key, value, version, applied_by) values ('runs.projects', $1::jsonb, 'e2e-ci-smoke-1.0.0', 'e2e-ci')`, [JSON.stringify({ projects: [{
      id: 'e2e-ci-smoke', repo: 'eduardez/cervanteslabs-integration-sandbox', guildId, channelId,
      project: 'e2e-ci-smoke', allowedRoles: ['admin'], repositoryId: '1520761492', budgetMinutes: 5,
      executionMode: 'clearml', maxActiveRuns: 1, approvedProfile: 'e2e-ci-smoke', approvedProfileVersion: '1.0.0', githubInstallationId: '200265250',
    }] })]);
    await db.q(`insert into run_artifacts (profile_name, profile_version, repository_id, commit_sha, image_digest, code_revision, provenance, approved_by, approved_at) values ('e2e-ci-smoke', '1.0.0', '1520761492', $1, $2, $1, $3::jsonb, 'e2e-ci', now())`, [
      headSha, imageDigest, JSON.stringify({ id: 'e2e-ci-provenance', image: 'ventero-lab-offline', entrypoint: 'app/train.py', image_digest: imageDigest, build_commit_sha: headSha }),
    ]);
    globalThis.__seededCiFixtures = true;
  }

  // Re-enroll same hostname → second worker reuses the same nodes row
  const stateDir2 = path.join(TMP, 'state2');
  const cfg2 = writeCfg(path.join(TMP, 'node2.toml'), { serverUrl: `${BASE}/api/v1`, nodeName: `${HOSTNAME}-b`, stateDir: stateDir2 });
  const child2 = spawn(MARITORNES_BIN, ['--config', cfg2, 'enroll', '--wait', '45', '--hostname', HOSTNAME], { env: baseEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let out2 = '';
  child2.stdout.on('data', (d) => { out2 += d.toString(); });
  child2.stderr.on('data', (d) => { out2 += d.toString(); });
  const code2 = await waitFor(async () => { const m = /Enrollment code: ([A-Z0-9]+)/.exec(out2); return m ? m[1] : null; }, 15000, 100);
  const approved2 = approveViaService(code2);
  const exit2 = await new Promise((res) => { child2.on('exit', res); setTimeout(() => res('timeout'), 45000); });
  const w2 = await db.q('select id, name, node_id from workers where id=$1', [approved2.worker_id]);
  const nodeCount = await db.q('select id from nodes where name=$1', [HOSTNAME]);
  record('D-01', 're-enroll same hostname creates second worker bound to the same node (no node duplication)', exit2 === 0 && w2[0]?.node_id === nodeId && nodeCount.length === 1 ? 'PASS-REAL' : 'FAIL', `workers=${w2.length} nodeId match=${w2[0]?.node_id === nodeId} nodes=${nodeCount.length}`);

  // Revoke the second worker's key then signed request → 403 revoked
  const pem2 = readKeyPem(path.join(stateDir2, 'identity/key.pem'));
  const fp2 = fpOfPem(pem2);
  await V.nodes.revokeCredential(fp2);
  const revoked = await signedFetch(pem2, fp2, 'POST', `${BASE}/api/v1/node/heartbeat`, { local_state: 'PAUSED' });
  record('D-02', 'revoked key credential rejected (403)', revoked.status === 403 ? 'PASS-REAL' : 'FAIL', `status=${revoked.status} ${revoked.text.slice(0, 60)}`);

  // Unauthorized researcher: role not in allowedRoles → denied, no run
  const mockDiscordFetch = (roles) => async (url) => {
    if (String(url).includes('/members/')) {
      return new Response(JSON.stringify({ roles }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ id: 'mock-msg', channel_id: channelId }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const denied = await V.runs.submitRun({
    actor: { userId: '1300000000000000001', roles: ['researcher'], guildId, channelId },
    prNumber: 3, repo: 'eduardez/cervanteslabs-integration-sandbox', interactionId: 'e2e-denied',
    deps: { fetchImpl: mockDiscordFetch([researcherRole]) },
  });
  record('D-03', 'unauthorized actor (researcher role) denied before any run created', denied.kind === 'denied' ? 'PASS-REAL' : 'FAIL', `kind=${denied.kind} ${String(denied.message || '').slice(0, 70)}`);

  // PR policy failures with mocked GitHub PR (open, wrong head SHA / missing artifact / draft)
  const ghBase = (over) => ({
    number: 3, state: 'open', draft: false, html_url: 'https://github.com/eduardez/cervanteslabs-integration-sandbox/pull/3',
    base: { sha: 'cbda3953dc297163a849e07f974bbf9c5baff7ef', repo: { id: 1520761492, full_name: 'eduardez/cervanteslabs-integration-sandbox' } },
    head: { sha: '4b6d2f3a2d6c523055beceb3d2656f46fbee3db3', repo: { id: 1520761492, full_name: 'eduardez/cervanteslabs-integration-sandbox' } },
    ...over,
  });
  const ghFetch = (pr) => async (url) => new Response(JSON.stringify(pr), { status: 200, headers: { 'content-type': 'application/json' } });

  // Missing artifact: unknown head SHA → WAITING_REVIEW, no dispatch
  const missingPr = ghBase({ head: { sha: 'a'.repeat(40), repo: { id: 1520761492, full_name: 'eduardez/cervanteslabs-integration-sandbox' } } });
  const missingArtifact = await V.runs.submitRun({
    actor: { userId: '1300000000000000002', roles: ['admin'], guildId, channelId }, prNumber: 3, repo: 'eduardez/cervanteslabs-integration-sandbox', interactionId: 'e2e-artifact',
    prFixture: missingPr,
    deps: { fetchImpl: mockDiscordFetch([adminRole]), githubFetchImpl: ghFetch(missingPr) },
  });
  record('D-04', 'modified/unapproved PR head SHA blocked (WAITING_REVIEW, no ClearML task)', missingArtifact.kind === 'blocked' && missingArtifact.run?.admission_state === 'WAITING_REVIEW' ? 'PASS-REAL' : 'FAIL', `kind=${missingArtifact.kind} state=${missingArtifact.run?.admission_state} stage=${missingArtifact.run?.result?.stage}`);

  // Draft PR → blocked
  const draftFixture = ghBase({ draft: true });
  const draftPr = await V.runs.submitRun({
    actor: { userId: '1300000000000000002', roles: ['admin'], guildId, channelId }, prNumber: 3, repo: 'eduardez/cervanteslabs-integration-sandbox', interactionId: 'e2e-draft',
    prFixture: draftFixture,
    deps: { fetchImpl: mockDiscordFetch([adminRole]), githubFetchImpl: ghFetch(draftFixture) },
  });
  record('D-05', 'draft PR blocked at PR stage', draftPr.kind === 'blocked' ? 'PASS-REAL' : 'FAIL', `kind=${draftPr.kind} state=${draftPr.run?.admission_state}`);

  // Fork PR → blocked at repo-isolation
  const forkFixture = ghBase({ head: { ...ghBase().head, repo: { id: 999999, full_name: 'evil/fork' } } });
  const forkPr = await V.runs.submitRun({
    actor: { userId: '1300000000000000002', roles: ['admin'], guildId, channelId }, prNumber: 3, repo: 'eduardez/cervanteslabs-integration-sandbox', interactionId: 'e2e-fork',
    prFixture: forkFixture,
    deps: { fetchImpl: mockDiscordFetch([adminRole]), githubFetchImpl: ghFetch(forkFixture) },
  });
  record('D-06', 'fork PR blocked at repo-isolation', forkPr.kind === 'blocked' && forkPr.run?.result?.stage === 'repo-isolation' ? 'PASS-REAL' : 'FAIL', `stage=${forkPr.run?.result?.stage}`);

  // ClearML unavailable → fail closed. Construct client with failing fetch to prove
  // preflightDispatch propagates as 503-equivalent (execution_mode stays simulation? no:
  // check via preflightDispatch directly with a failing queue lookup).
  const failingClient = new V.clearmlClient.ClearMLClient({ fetchImpl: async () => { throw new Error('ECONNREFUSED e2e'); } });
  let clearmlFailClosed = false;
  try {
    await V.clearmlQueues.getQueueByName(LAB_QUEUE, failingClient);
  } catch { clearmlFailClosed = true; }
  record('D-07', 'ClearML unreachable fails closed (client throws, no false queue/task)', clearmlFailClosed ? 'PASS-REAL' : 'FAIL', 'getQueueByName throws on transport error');

  // PG restart reconnection: restart container, wait for DB, assert the
  // already-running Ventero HTTP server reconnects its pooled client.
  // Hosted CI has no docker/container: skip and say so explicitly.
  if (CI_MODE) {
    record('D-08', 'PostgreSQL restart: Ventero HTTP server survives and reconnects pool', 'NOT-RUN', 'skipped in CI: no docker container restart available; pool.on(error) covered by unit tests');
  } else {
  const restart = spawnSync('docker', ['restart', 'ventero-pg-integration'], { encoding: 'utf8', timeout: 60000 });
  await waitFor(async () => { const r = await db.q('select 1 as ok'); return r[0]?.ok === 1; }, 30000, 300);
  let liveAfter = null, signedAfter = null, reconnected = false;
  try {
    liveAfter = await fetch(`${BASE}/api/v1/health/live`);
    await waitFor(async () => {
      signedAfter = await signedFetch(newPem, newFp, 'POST', `${BASE}/api/v1/node/heartbeat`, { local_state: 'PAUSED' });
      return signedAfter.status === 200 ? true : null;
    }, 20000, 500);
    reconnected = signedAfter?.status === 200;
  } catch (e) {
    reconnected = false;
    signedAfter = signedAfter ?? { status: 0, text: String(e?.message || e) };
  }
  const logLines = serverLog.join('').split('\n');
  const crashLines = logLines.filter((l) => /terminating connection|Unhandled|uncaught|Emitted 'error'|connection error|ECONNRESET/i.test(l)).slice(0, 2).map((l) => l.trim().slice(0, 110));
  record('D-08', 'PostgreSQL restart: Ventero HTTP server survives and reconnects pool', restart.status === 0 && Boolean(liveAfter?.ok) && reconnected ? 'PASS-REAL' : 'FAIL',
    `docker=${restart.status} live=${liveAfter?.status ?? 'ERR'} signed=${signedAfter?.status ?? 0} server_exit=${globalThis.__venteroExit ?? 'alive'}${reconnected ? '' : ` cause=${crashLines.join(' / ') || String(signedAfter?.text || '').slice(0, 90)}`}`);
  }

  // Process-level persistence: stop and start Ventero against the same DB and
  // prove the rotated credential (persisted in Postgres) still verifies.
  if (serverProc) {
    serverProc.kill('SIGTERM');
    await new Promise((r) => { serverProc.once('exit', r); setTimeout(r, 3000); });
  }
  await waitFor(async () => {
    try { await fetch(`${BASE}/api/v1/health/live`); return false; } catch { return true; }
  }, 10000, 200);
  serverProc = null;
  globalThis.__venteroExit = undefined;
  await startVenteroServer();
  const afterReboot = await signedFetch(newPem, newFp, 'POST', `${BASE}/api/v1/node/heartbeat`, { local_state: 'PAUSED' });
  record('D-09', 'Ventero restart against same DB: persisted node credential still verifies', afterReboot.status === 200 ? 'PASS-REAL' : 'FAIL', `status=${afterReboot.status} node=${afterReboot.json?.worker_id?.slice(0, 8) ?? 'n/a'}`);

  return { guildId, channelId, adminRole };
}

async function phaseC(phaseB) {
  section('Phase C — real ClearML lab dispatch + reconcile');
  if (CI_MODE && !GATE) {
    record('C-00', 'lab dispatch phase (C-00..C-07)', 'NOT-RUN', 'skipped in CI: requires self-hosted GPU runner, lab network, lab evidence and E2E_LAB_E2E=true');
    return null;
  }
  const evidence = JSON.parse(fs.readFileSync(path.join(EVIDENCE, 'artifact.json'), 'utf8'));
  const prjson = JSON.parse(fs.readFileSync(path.join(EVIDENCE, 'pr.json'), 'utf8'));
  const queueJson = JSON.parse(fs.readFileSync(path.join(EVIDENCE, 'queue.json'), 'utf8'));
  // Latest runs.profiles may be a transient test revision; fall back to the
  // most recent revision that still carries the approved lab profile.
  let profile = (await V.config.loadRunProfiles()).find((p) => p.name === 'lab-smoke');
  if (!profile) {
    const [row] = await db.q(`select value from config_revisions where config_key='runs.profiles' and value->'profiles' @> '[{"name":"lab-smoke"}]'::jsonb order by applied_at desc limit 1`);
    profile = row?.value?.profiles?.find((p) => p.name === 'lab-smoke') ?? null;
  }
  record('C-00', 'approved lab profile + artifact loaded from DB/evidence', Boolean(profile) && evidence.image_digest === profile?.imageDigest ? 'PASS-REAL' : 'FAIL', `profile=${profile?.name}@${profile?.version} queue=${profile?.clearMlQueue}`);

  // Verify Artifact approval precondition exists in DB (counted, no mutation).
  const art = profile ? await V.runPolicy.findApprovedArtifact(profile, profile.repositoryId, evidence.build_commit_sha) : null;
  record('C-01', 'approved artifact row resolvable for PR head SHA', Boolean(art) ? 'PASS-REAL' : 'FAIL', art ? `artifact=${String(art.id).slice(0, 8)}` : 'missing artifact row');

  // Live GitHub PR (real App creds, read-only) — PR #3 is the open PR whose head
  // SHA matches the approved artifact.
  let livePr = null, livePrErr = null;
  try {
    const { getGitHubClient, getGitHubConfig } = await import(path.join(VENTERO, 'src/lib/server/github/client.ts'));
    livePr = await getGitHubClient().getPull(getGitHubConfig(), 'eduardez/cervanteslabs-integration-sandbox', 3);
  } catch (e) { livePrErr = e.message; }
  record('C-02', 'live GitHub PR resolved (read-only, real App credentials; PR #3 open, head matches artifact)', livePr && livePr.state === 'open' && livePr.head.sha === evidence.build_commit_sha ? 'PASS-REAL' : 'BLOCKED', livePr ? `PR#${livePr.number} ${livePr.state} head=${livePr.head.sha.slice(0, 8)}` : String(livePrErr).slice(0, 90));

  // Real ClearML queue + worker reachable
  let queueOk = false, queueErr = null;
  try {
    const q = await V.clearmlQueues.getQueueByName(LAB_QUEUE);
    queueOk = Boolean(q && q.id === queueJson.id);
  } catch (e) { queueErr = e.message; }
  record('C-03', `ClearML lab queue ${LAB_QUEUE} reachable (read-only)`, queueOk ? 'PASS-REAL' : 'BLOCKED', queueOk ? `queue=${queueJson.id}` : String(queueErr).slice(0, 90));

  const labContext = { profile, evidence, prjson };
  if (!GATE) {
    record('C-04', 'submitRun real dispatch creates ClearML lab task', 'NOT-RUN', 'gated: E2E_LAB_E2E=true required (creates a live lab task)');
    record('C-05', 'real GPU workload completed via ClearML lab agent + reconcileRuns COMPLETED', 'NOT-RUN', 'gated');
    record('C-06', 'delivery transport drained with mocked Discord/GitHub (honest distinction)', 'NOT-RUN', 'gated');
    record('C-07', 'duplicate submit / idempotency key → no second task', 'NOT-RUN', 'gated');
    return { labContext };
  }

  // ---- full lab run (opt-in)
  const preExistingTaskIds = new Set((await V.clearmlTasks.getTasks ? [] : []));
  const mockDiscord = async (url) => {
    if (String(url).includes('/members/')) return new Response(JSON.stringify({ roles: [venteroEnv.DISCORD_ROLE_ADMIN] }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ id: `mock-${Date.now()}`, channel_id: (venteroEnv.DISCORD_ALLOWED_CHANNEL_IDS || '').split(',')[0] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const ghPr = {
    number: 3, state: 'open', draft: false, html_url: livePr?.html_url ?? 'https://github.com/eduardez/cervanteslabs-integration-sandbox/pull/3',
    base: { sha: livePr?.base.sha ?? prjson.baseRefOid ?? '0'.repeat(40), repo: { id: 1520761492, full_name: 'eduardez/cervanteslabs-integration-sandbox' } },
    head: { sha: livePr?.head.sha ?? evidence.build_commit_sha, repo: { id: 1520761492, full_name: 'eduardez/cervanteslabs-integration-sandbox' } },
  };
  const ghFetchImpl = async () => new Response(JSON.stringify(ghPr), { status: 200, headers: { 'content-type': 'application/json' } });
  const actor = { userId: '1300000000000000002', roles: ['admin'], guildId: venteroEnv.DISCORD_GUILD_ID, channelId: (venteroEnv.DISCORD_ALLOWED_CHANNEL_IDS || '').split(',')[0]?.trim() };
  let outcome = await V.runs.submitRun({
    actor, prNumber: ghPr.number, repo: 'eduardez/cervanteslabs-integration-sandbox', interactionId: `e2e-${Date.now()}`,
    deps: { fetchImpl: mockDiscord, githubFetchImpl: ghFetchImpl },
  });
  // A previous identical admitted run is returned as duplicate; a deliberate
  // rerun requires the explicit priorRunDisplayId flag.
  if (outcome.kind === 'duplicate' && /deliberate rerun/i.test(outcome.message || '')) {
    const priorDisplay = /`([A-Z]+-\d+)`/.exec(outcome.message || '')?.[1] ?? null;
    outcome = await V.runs.submitRun({
      actor, prNumber: ghPr.number, repo: 'eduardez/cervanteslabs-integration-sandbox', interactionId: `e2e-rerun-${Date.now()}`,
      rerun: true, priorRunDisplayId: priorDisplay,
      deps: { fetchImpl: mockDiscord, githubFetchImpl: ghFetchImpl },
    });
  }
  const run = outcome.run;
  const admitted = outcome.kind === 'admitted' && run?.task_id && run?.execution_state === 'QUEUED';
  record('C-04', 'submitRun real dispatch creates ClearML lab task', admitted ? 'PASS-REAL' : 'FAIL', `kind=${outcome.kind} run=${run?.display_id} task=${String(run?.task_id || '').slice(0, 8)} state=${run?.execution_state} msg=${String(outcome.message || '').slice(0, 80)}`);
  if (!admitted) {
    record('C-05', 'real GPU workload completed + reconciled', 'BLOCKED', 'dispatch not admitted');
    return { labContext, run };
  }

  // Duplicate submit while active must not create a second task (either explicit
  // duplicate or project-quota block; both fail closed).
  const runCountBefore = (await db.q('select count(*)::int n from runs where project=$1', ['lab-smoke']))[0].n;
  const dup = await V.runs.submitRun({
    actor, prNumber: ghPr.number, repo: 'eduardez/cervanteslabs-integration-sandbox', interactionId: `e2e-dup-${Date.now()}`,
    deps: { fetchImpl: mockDiscord, githubFetchImpl: ghFetchImpl },
  });
  const runCountAfter = (await db.q('select count(*)::int n from runs where project=$1', ['lab-smoke']))[0].n;
  const dupOk = (dup.kind === 'duplicate' || (dup.kind === 'blocked' && /quota/i.test(dup.message || ''))) && runCountAfter === runCountBefore;
  record('C-07', 'duplicate submit while active creates no second run/task (duplicate or quota block)', dupOk ? 'PASS-REAL' : 'FAIL', `kind=${dup.kind} runs ${runCountBefore}→${runCountAfter} msg=${String(dup.message||'').slice(0,60)}`);

  // Wait for task to progress to COMPLETED via reconcileRuns polling (real ClearML status).
  let terminal = null;
  const deadline = Date.now() + 12 * 60 * 1000;
  while (Date.now() < deadline) {
    await V.runs.reconcileRuns();
    const [row] = await db.q('select execution_state, terminal_at, task_id from runs where id=$1', [run.id]);
    if (terminal === null && row?.execution_state === 'RUNNING') terminal = 'running';
    if (row?.terminal_at) { terminal = row.execution_state; break; }
    await new Promise((r) => setTimeout(r, 10000));
  }
  const [finalRun] = await db.q('select execution_state, dispatch_state, admission_state, result, terminal_at, task_id from runs where id=$1', [run.id]);
  record('C-05', 'real GPU workload completed via ClearML lab agent + reconcileRuns COMPLETED', finalRun?.execution_state === 'COMPLETED' ? 'PASS-REAL' : 'FAIL', `state=${finalRun?.execution_state} result=${JSON.stringify(finalRun?.result)?.slice(0, 120)}`);

  // Delivery drain with mocked transports: no real Discord/GitHub calls.
  // Drain only this run's outbox rows: park other runs' due rows beyond the
  // window, drain, restore. Prevents mocking other runs' deliveries as sent.
  // (Prior harness crashes may have left mock-* rows; reset those first.)
  await db.q(`update run_deliveries set status='pending', attempts=0, remote_id=null, sent_at=null, next_attempt_at=now(), updated_at=now() where remote_id like 'mock-%' and run_id <> $1`, [run.id]);
  const parked = await db.q(`select id, next_attempt_at from run_deliveries where run_id <> $1 and status in ('pending','retry')`, [run.id]);
  await db.q(`update run_deliveries set next_attempt_at = now() + interval '2 hours' where run_id <> $1 and status in ('pending','retry')`, [run.id]);
  const mockDiscordDelivery = mockDiscord;
  const mockGhDelivery = async (url, init = {}) => {
    const method = String(init?.method || 'GET').toUpperCase();
    const json = { status: 200, headers: { 'content-type': 'application/json' } };
    if (String(url).includes('/comments') && method === 'GET') return new Response(JSON.stringify([]), json);
    return new Response(JSON.stringify({ id: 'mock-comment-1', body: String(init?.body || ''), user: { type: 'Bot' } }), json);
  };
  const ghMod = await import(path.join(VENTERO, 'src/lib/server/github/client.ts'));
  const deliveryDeps = () => ({ fetchImpl: mockDiscordDelivery, githubFetchImpl: mockGhDelivery, github: ghMod.getGitHubClient(), githubConfig: ghMod.getGitHubConfig() });
  let drained = 0;
  for (let i = 0; i < 12; i += 1) {
    const n = await V.delivery.drainRunDeliveries(25, deliveryDeps());
    drained += n;
    const left = (await db.q(`select count(*)::int n from run_deliveries where run_id=$1 and status in ('pending','retry','claimed')`, [run.id]))[0].n;
    if (left === 0 || n === 0) break;
  }
  for (const row of parked) await db.q('update run_deliveries set next_attempt_at = $2 where id = $1', [row.id, row.next_attempt_at]);
  const pendingDeliveries = await db.q('select count(*)::int as n from run_deliveries where run_id=$1 and status not in ($$sent$$)', [run.id]);
  const deliveredOps = (await db.q('select destination, kind, status, attempts from run_deliveries where run_id=$1 order by seq, destination', [run.id]));
  const allSent = pendingDeliveries[0]?.n === 0 && deliveredOps.length > 0;
  record('C-06', 'delivery transport drained with mocked Discord/GitHub (no real publication)', allSent ? 'PASS-SIM' : 'FAIL', `rows=${deliveredOps.length} drained=${drained} unsent=${pendingDeliveries[0]?.n} states=${deliveredOps.map((d) => d.status[0]).join('')}`);

  // Stop task (safety) only if it is still running.
  try {
    const t = await V.clearmlTasks.getTask(run.task_id);
    if (t && !['completed', 'failed', 'stopped', 'closed'].includes(String(t.status))) await V.clearmlTasks.stopTask(run.task_id);
  } catch {}
  return { labContext, run };
}

// ---------------------------------------------------------------- main

let phaseBResult = null;
let labRun = null;
try {
  await loadVentero();
  await phaseA();
  phaseBResult = await phaseB();
  await phaseD(phaseBResult);
  labRun = await phaseC(phaseBResult);
} catch (e) {
  console.error('HARNESS ERROR:', e?.stack || e);
  record('Z-ERR', 'harness completed', 'FAIL', String(e?.message || e).slice(0, 200));
} finally {
  try { if (serverProc) { serverProc.kill('SIGTERM'); await new Promise((r) => setTimeout(r, 500)); if (!serverProc.killed) serverProc.kill('SIGKILL'); } } catch {}
  try { await V?.db?.closePool?.(); } catch {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  // Idempotent cleanup: remove only this harness's hostname-scoped rows and
  // the CI-seeded run fixtures (only when this run seeded them).
  try {
    const { Pool } = await import('pg');
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 2000 });
    await pool.query('delete from gpu_devices where node_id in (select id from nodes where name=$1)', [HOSTNAME]).catch(() => {});
    await pool.query('delete from node_credentials where worker_id in (select id from workers where name like $1)', [`${HOSTNAME}%`]).catch(() => {});
    await pool.query('delete from enroll_sessions where hostname=$1', [HOSTNAME]).catch(() => {});
    await pool.query('delete from workers where name like $1', [`${HOSTNAME}%`]).catch(() => {});
    await pool.query('delete from nodes where name=$1', [HOSTNAME]).catch(() => {});
    if (globalThis.__seededCiFixtures) {
      await pool.query(`delete from run_events where run_id in (select id from runs where project='e2e-ci-smoke')`).catch(() => {});
      await pool.query(`delete from run_deliveries where run_id in (select id from runs where project='e2e-ci-smoke')`).catch(() => {});
      await pool.query(`delete from runs where project='e2e-ci-smoke'`).catch(() => {});
      await pool.query(`delete from run_artifacts where profile_name='e2e-ci-smoke'`).catch(() => {});
      await pool.query(`delete from config_revisions where applied_by='e2e-ci'`).catch(() => {});
    }
    await pool.end().catch(() => {});
  } catch {}
  try { fs.mkdirSync(path.dirname(RESULTS_PATH), { recursive: true }); } catch {}
  fs.writeFileSync(RESULTS_PATH, JSON.stringify({ generated_at: new Date().toISOString(), results }, null, 2));
  console.log(`\n=== MATRIX (${results.length}) ===`);
  for (const r of results) console.log(`${r.class.padEnd(10)} ${r.id.padEnd(22)} ${r.name}${r.evidence ? ` — ${r.evidence}` : ''}`);
  console.log(`\nresults: ${RESULTS_PATH}`);
  // Fail-closed exit: any FAIL (incl. Z-ERR) fails the run; documented NOT-RUN skips do not.
  process.exit(results.some((r) => r.class === 'FAIL') ? 1 : 0);
}
