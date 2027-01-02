#!/usr/bin/env bun
/**
 * File: scripts/audit-nodes.mjs
 * Purpose: Node/GPU/ClearML worker reconciliation audit. DRY-RUN by default —
 *          prints findings and a SQL reconciliation plan without writing.
 *          --apply executes the plan's safe UPDATEs in one transaction.
 *          --json emits machine-readable findings + plan.
 * Usage: bun scripts/audit-nodes.mjs [--apply] [--json]
 * Backlinks: src/lib/db/schema.ts, src/lib/server/workers/reconcile.ts
 * Last: 2027-01-02
 */

import fs from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';

const args = new Set(process.argv.slice(2));
const apply = args.has('--apply');
const json = args.has('--json');

function databaseUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const envPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = /^\s*DATABASE_URL\s*=\s*(.+?)\s*$/.exec(line);
      if (m) return m[1].replace(/^['"]|['"]$/g, '');
    }
  }
  throw new Error('DATABASE_URL not set and not found in .env');
}

const client = new Client({ connectionString: databaseUrl(), connectionTimeoutMillis: 3000 });
await client.connect();

try {
  const workers = (
    await client.query(
      `select id, name, clearml_id, node_id, state, trust_profile, gpu_memory_gb, gpu_type, policy
       from workers order by name`
    )
  ).rows;
  const nodes = (await client.query(`select id, name, state from nodes order by name`)).rows;
  const devices = (
    await client.query(`select id, node_id, uuid, model, memory_mb, state from gpu_devices order by uuid`)
  ).rows;

  // 1. Duplicate worker rows: same clearml_id, or name-prefix families
  //    (israfel-vitest-*, <hostname>-<enroll code>, ...).
  const byClearml = {};
  for (const w of workers) {
    if (!w.clearml_id) continue;
    (byClearml[w.clearml_id] ||= []).push(w);
  }
  const duplicateClearmlIds = Object.entries(byClearml)
    .filter(([, list]) => list.length > 1)
    .map(([clearml_id, list]) => ({ clearml_id, worker_ids: list.map((w) => w.id), names: list.map((w) => w.name) }));

  const prefixOf = (name) => {
    const m = /^(.+?)-(?:vitest-\d+-\d+|[A-Z2-9]{8})$/.exec(name);
    return m ? m[1] : null;
  };
  const byPrefix = {};
  for (const w of workers) {
    const prefix = prefixOf(w.name);
    if (!prefix) continue;
    (byPrefix[prefix] ||= []).push(w);
  }
  const duplicateNamePrefixes = Object.entries(byPrefix)
    .filter(([, list]) => list.length > 1)
    .map(([prefix, list]) => ({ prefix, worker_ids: list.map((w) => w.id), names: list.map((w) => w.name) }));

  // 2. Unlinked ClearML workers: CLEARML agent rows with no physical node.
  const unlinkedClearmlWorkers = workers
    .filter((w) => w.clearml_id && !w.node_id)
    .map((w) => ({ id: w.id, name: w.name, clearml_id: w.clearml_id, state: w.state, trust_profile: w.trust_profile }));

  // 3. Devices double-counted: same accelerator uuid reported by several
  //    workers' policy.accelerators, or duplicated gpu_devices rows.
  const uuidOwners = {};
  for (const w of workers) {
    const accs = Array.isArray(w.policy?.accelerators) ? w.policy.accelerators : [];
    for (const a of accs) {
      if (!a?.uuid) continue;
      (uuidOwners[a.uuid] ||= []).push({ worker_id: w.id, worker: w.name });
    }
  }
  const doubleCountedDevices = Object.entries(uuidOwners)
    .filter(([, owners]) => owners.length > 1)
    .map(([uuid, owners]) => ({ uuid, owners }));
  const deviceUuidCounts = {};
  for (const d of devices) if (d.uuid) deviceUuidCounts[d.uuid] = (deviceUuidCounts[d.uuid] || 0) + 1;
  const duplicateDeviceRows = Object.entries(deviceUuidCounts)
    .filter(([, n]) => n > 1)
    .map(([uuid, count]) => ({ uuid, count }));

  // 4. Workers whose gpu_memory_gb disagrees with the sum of their node's
  //    gpu_devices (per linked node; devices counted once).
  const deviceSumByNode = {};
  for (const d of devices) deviceSumByNode[d.node_id] = (deviceSumByNode[d.node_id] || 0) + d.memory_mb;
  const vramMismatches = workers
    .filter((w) => w.node_id && (deviceSumByNode[w.node_id] || 0) > 0)
    .filter((w) => w.gpu_memory_gb * 1024 !== deviceSumByNode[w.node_id])
    .map((w) => ({
      worker_id: w.id,
      worker: w.name,
      node_id: w.node_id,
      worker_mb: w.gpu_memory_gb * 1024,
      devices_mb: deviceSumByNode[w.node_id],
    }));

  // SQL reconciliation plan (never executes without --apply).
  const plan = [];
  for (const u of unlinkedClearmlWorkers) {
    plan.push({
      reason: 'mark ClearML worker as unlinked resource (never a node / approved capacity)',
      sql: `update workers set policy = case when policy ? 'unlinked' then policy else jsonb_set(policy, '{unlinked}', 'true'::jsonb) end where id = '${u.id}';`,
    });
  }
  for (const d of duplicateDeviceRows) {
    plan.push({
      reason: 'dedupe gpu_devices by hardware uuid (keep lowest id)',
      sql: `delete from gpu_devices where uuid = '${d.uuid}' and id <> (select min(id) from gpu_devices where uuid = '${d.uuid}');`,
    });
  }
  for (const node of nodes) {
    if (!deviceSumByNode[node.id]) continue;
    const target = deviceSumByNode[node.id];
    plan.push({
      reason: `align workers.gpu_memory_gb with node devices sum (${target} MB) for node ${node.name}`,
      sql: `update workers set gpu_memory_gb = round(${target} / 1024.0) where node_id = '${node.id}';`,
    });
  }

  const report = {
    apply,
    counts: {
      workers: workers.length,
      nodes: nodes.length,
      gpu_devices: devices.length,
      unlinked_clearml_workers: unlinkedClearmlWorkers.length,
      double_counted_devices: doubleCountedDevices.length,
      duplicate_name_prefixes: duplicateNamePrefixes.length,
      duplicate_clearml_ids: duplicateClearmlIds.length,
      vram_mismatches: vramMismatches.length,
    },
    findings: {
      duplicateClearmlIds,
      duplicateNamePrefixes,
      unlinkedClearmlWorkers,
      doubleCountedDevices,
      duplicateDeviceRows,
      vramMismatches,
    },
    plan,
  };

  if (apply) {
    await client.query('begin');
    const applied = [];
    for (const step of plan) {
      try {
        await client.query(step.sql);
        applied.push(step.sql);
      } catch (e) {
        await client.query('rollback');
        console.error(JSON.stringify({ failed: step.sql, error: String(e?.message ?? e) }));
        process.exitCode = 1;
        break;
      }
    }
    if (process.exitCode !== 1) await client.query('commit');
    report.applied = applied.length;
  }

  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`audit-nodes (${apply ? 'APPLY' : 'dry-run'}):`, JSON.stringify(report.counts, null, 2));
    if (duplicateClearmlIds.length) console.log('duplicate clearml_id:', duplicateClearmlIds);
    if (duplicateNamePrefixes.length) console.log('duplicate name prefixes:', duplicateNamePrefixes.map((d) => d.prefix));
    if (unlinkedClearmlWorkers.length) console.log('unlinked ClearML workers:', unlinkedClearmlWorkers.map((u) => u.name));
    if (doubleCountedDevices.length) console.log('devices reported by several workers:', doubleCountedDevices.map((d) => d.uuid));
    if (duplicateDeviceRows.length) console.log('duplicate gpu_devices rows:', duplicateDeviceRows);
    if (vramMismatches.length) console.log('worker gpu_memory_gb != node devices sum:', vramMismatches);
    console.log('\nSQL plan (dry-run, not executed):');
    for (const step of plan) console.log(`-- ${step.reason}\n${step.sql}`);
    if (apply) console.log(`\napplied ${report.applied ?? 0}/${plan.length} statements`);
  }
} finally {
  await client.end();
}
