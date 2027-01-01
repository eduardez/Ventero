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
    // Approved template catalogue (PR05): golfo-v1 pinned runtime + schema.
    const templates = [
      {
        name: 'golfo-v1',
        version: '1.0.0',
        params_schema: {
          type: 'object',
          properties: {
            dataset: { enum: ['minigolfo-es-v1', 'minigolfo-ca-v1', 'synthetic-grid'] },
            max_runtime_minutes: { type: 'integer', minimum: 1, maximum: 240 },
            vram_gb_required: { type: 'integer', minimum: 1 },
            needs_bf16: { type: 'boolean' },
          },
          additionalProperties: true,
        },
        image: 'pytorch/pytorch:2.7.1-cuda12.6-cudnn9-runtime',
        image_digest: 'sha256:2b59b1b91885677814f78be1f8df48a25d5dc952eb6580eaecfefca510f9afd3',
      },
      // DEV fixture template for the Discord research flow: short deterministic smoke.
      {
        name: 'smoke-v1',
        version: '1.0.0',
        params_schema: {
          type: 'object',
          properties: {
            seed: { type: 'integer', minimum: 1, maximum: 2147483647, default: 42 },
            epochs: { type: 'integer', minimum: 1, maximum: 3, default: 1 },
            synthetic: { type: 'boolean', default: true },
          },
          additionalProperties: false,
        },
        image: 'pytorch/pytorch:2.7.1-cuda12.6-cudnn9-runtime',
        image_digest: 'sha256:2b59b1b91885677814f78be1f8df48a25d5dc952eb6580eaecfefca510f9afd3',
      },
    ];
    for (const t of templates) {
      await client.query(
        `INSERT INTO template_versions
           (name, version, params_schema, image, image_digest, approved_by, approved_at)
         VALUES ($1,$2,$3,$4,$5,'seed',now())
         ON CONFLICT (name, version) DO NOTHING`,
        [t.name, t.version, JSON.stringify(t.params_schema), t.image, t.image_digest]
      );
    }
    // Operational Discord policy: fixture project `demo` and submissions enabled.
    await client.query(
      `INSERT INTO config_revisions (config_key, value, version, applied_by)
       SELECT k, v, '1', 'seed' FROM (VALUES
         ('discord.projects', $1::jsonb),
         ('discord.submissions', '{"enabled":true}'::jsonb)
       ) AS seed(k, v)
       WHERE NOT EXISTS (
         SELECT 1 FROM config_revisions c WHERE c.config_key = seed.k
       )`,
      [JSON.stringify({
        projects: [{
          id: 'demo',
          templates: ['smoke-v1'],
          datasets: ['synthetic-v1'],
          allowedRoles: ['researcher', 'admin'],
          allowedChannelIds: [],
          maxActiveJobs: 2,
          maxRuntimeMinutes: 5,
        }],
      })]
    );
    await client.query('COMMIT');
    console.log(`seeded ${workers.length} workers, ${principals.length} principals, ${templates.length} templates`);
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
