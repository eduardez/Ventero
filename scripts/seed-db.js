#!/usr/bin/env node
/**
 * File: scripts/seed-db.js
 * Purpose: Idempotent dev seed — GPU fixtures from the plan (§15) with
 *          trust profiles, queues, BF16 flags; plus dev principals for every
 *          role. Never contacts ClearML/Discord/GitHub.
 * Backlinks: src/lib/db/schema.ts, docker-compose postgres
 * Last: 2025-12-30
 */

import pg from 'pg';

const url = process.env.DATABASE_URL || 'postgresql://ventero:ventero@localhost:5432/ventero';
const client = new pg.Client({ connectionString: url });

const WORKER_ROLE_ID = 'sim';

const workers = [
  {
    name: 'israfel',
    capability: ['no-bf16'],
    trust_profile: 'TRUSTED_SMOKE',
    queue: 'gpu-israfel',
    israfel: true,
    gpu_type: 'NVIDIA GeForce GTX 1050',
    gpu_memory_gb: 4,
    supports_bf16: false,
    is_trusted_smoke: true,
    state: 'AVAILABLE',
  },
  {
    name: 'shared-3060',
    capability: ['bf16'],
    trust_profile: 'REVIEWED_RESEARCH',
    queue: 'gpu-shared',
    israfel: false,
    gpu_type: 'NVIDIA GeForce RTX 3060',
    gpu_memory_gb: 12,
    supports_bf16: true,
    is_trusted_smoke: false,
    state: 'AVAILABLE',
  },
  {
    name: 'shared-3090',
    capability: ['bf16'],
    trust_profile: 'DEDICATED_SECURE',
    queue: 'gpu-secure',
    israfel: false,
    gpu_type: 'NVIDIA GeForce RTX 3090',
    gpu_memory_gb: 24,
    supports_bf16: true,
    is_trusted_smoke: false,
    state: 'AVAILABLE',
  },
  {
    name: 'secure-4090',
    capability: ['bf16', 'dedicated-secure'],
    trust_profile: 'DEDICATED_SECURE',
    queue: 'gpu-secure',
    israfel: false,
    gpu_type: 'NVIDIA GeForce RTX 4090',
    gpu_memory_gb: 24,
    supports_bf16: true,
    is_trusted_smoke: false,
    state: 'PAUSED',
  },
  {
    name: 'a100-80',
    capability: ['bf16', 'dedicated-secure'],
    trust_profile: 'DEDICATED_SECURE',
    queue: 'gpu-secure',
    israfel: false,
    gpu_type: 'NVIDIA A100 80GB',
    gpu_memory_gb: 80,
    supports_bf16: true,
    is_trusted_smoke: false,
    state: 'OFFLINE',
  },
  {
    name: 'pending-h200',
    capability: ['bf16'],
    trust_profile: 'REVIEWED_RESEARCH',
    queue: 'gpu-shared',
    israfel: false,
    gpu_type: 'NVIDIA H200',
    gpu_memory_gb: 141,
    supports_bf16: true,
    is_trusted_smoke: false,
    state: 'PENDING_APPROVAL',
  },
];

const principals = ['admin', 'reviewer', 'researcher', 'outsider'].map((role) => ({
  discord_user_id: `dev_${role}`,
  role,
  role_snapshot: { username: `dev_${role}`, role, seeded: true },
}));

async function main() {
  await client.connect();
  try {
    await client.query('BEGIN');
    for (const w of workers) {
      await client.query(
        `INSERT INTO workers
          (name, discord_role_id, capability, trust_profile, queue, israfel, gpu_type,
           gpu_memory_gb, supports_bf16, clearml_id, is_trusted_smoke, state)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NULL,$10,$11)
         ON CONFLICT (name) DO NOTHING`,
        [
          w.name,
          WORKER_ROLE_ID,
          w.capability,
          w.trust_profile,
          w.queue,
          w.israfel,
          w.gpu_type,
          w.gpu_memory_gb,
          w.supports_bf16,
          w.is_trusted_smoke,
          w.state,
        ]
      );
    }
    for (const p of principals) {
      await client.query(
        `INSERT INTO principals (discord_user_id, role, role_snapshot)
         VALUES ($1,$2,$3)
         ON CONFLICT (discord_user_id) DO NOTHING`,
        [p.discord_user_id, p.role, JSON.stringify(p.role_snapshot)]
      );
    }
    await client.query('COMMIT');
    console.log(`seeded ${workers.length} workers, ${principals.length} principals`);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error('seed failed:', err.message);
  process.exit(1);
});
