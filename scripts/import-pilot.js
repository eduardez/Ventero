#!/usr/bin/env node
/**
 * File: scripts/import-pilot.js
 * Purpose: Idempotent export of the legacy ClearML pilot tasks into `jobs`.
 *          Reads a snapshot JSON (no network) of tasks from the authorized
 *          project, maps each task id via clearml_sync, marks runs
 *          origin:'IMPORTED' and never attributes a person by hostname.
 * Backlinks: src/lib/db/schema.ts, docs/
 * Last: 2027-01-01
 *
 * Snapshot shape: [{ task_id, name, project, status, created, started, completed, tags? }]
 * File: argument 1 or $PILOT_TASKS_FILE (required; no bundled fixture).
 * Re-running with the same snapshot inserts nothing (clearml_sync key).
 */

import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';

const url = process.env.DATABASE_URL || 'postgresql://ventero:ventero@localhost:5432/ventero';
const IMPORT_OWNER = 'clearml-pilot-import';
const GUILD_ID = 'cervanteslabs';

const STATE_BY_STATUS = {
  completed: 'COMPLETED',
  failed: 'FAILED',
  stopped: 'CANCELLED',
  in_progress: 'INTERRUPTED',
  queued: 'INTERRUPTED',
  created: 'INTERRUPTED',
};

function loadSnapshot() {
  const file = process.argv[2] || process.env.PILOT_TASKS_FILE;
  if (!file) throw new Error('snapshot file argument or PILOT_TASKS_FILE is required');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(raw)) throw new Error('snapshot must be an array of tasks');
  return { file, tasks: raw };
}

async function main() {
  const { file, tasks } = loadSnapshot();
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  let inserted = 0;
  let skipped = 0;
  try {
    await client.query('BEGIN');
    for (const t of tasks) {
      if (!t || typeof t.task_id !== 'string' || !t.task_id) {
        throw new Error(`invalid task entry: ${JSON.stringify(t)}`);
      }
      if (typeof t.project !== 'string' || !t.project.trim()) {
        throw new Error(`task ${t.task_id} is missing a project`);
      }
      const project = t.project.trim();
      const [existingSync] = (
        await client.query('SELECT clearml_task_id FROM clearml_sync WHERE clearml_task_id = $1 LIMIT 1', [
          t.task_id,
        ])
      ).rows;
      if (existingSync) {
        skipped += 1;
        continue;
      }
      const displayId = `imported-${t.task_id}`;
      const created = t.created ? new Date(t.created) : new Date();
      const state = STATE_BY_STATUS[String(t.status ?? '').toLowerCase()] ?? 'INTERRUPTED';
      const manifest = {
        version: 1,
        kind: 'imported',
        source: 'clearml-pilot',
        task_id: t.task_id,
        task_name: t.name ?? t.task_id,
        project,
        tags: Array.isArray(t.tags) ? t.tags : [],
      };
      await client.query(
        `INSERT INTO jobs
          (display_id, repo, project, commit_sha, manifest_json, manifest_hash, kind, trust_profile,
           image, image_digest, owner_discord_user_id, guild_id, state, state_machine,
           priority, origin, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,'imported','TRUSTED_SMOKE','unknown','unknown',$7,$8,$9,'import',$10,'IMPORTED',$11,$11)
         ON CONFLICT (display_id) DO NOTHING`,
        [
          displayId,
          project,
          project,
          t.task_id,
          JSON.stringify(manifest),
          'imported',
          IMPORT_OWNER,
          GUILD_ID,
          state,
          0,
          Number.isNaN(created.getTime()) ? new Date() : created,
        ]
      );
      await client.query(
        `INSERT INTO clearml_sync (clearml_task_id, job_id, clearml_status, status_updated_at)
         SELECT $1, id::text, $2, now() FROM jobs WHERE display_id = $3
         ON CONFLICT DO NOTHING`,
        [t.task_id, String(t.status ?? 'unknown'), displayId]
      );
      inserted += 1;
    }
    await client.query('COMMIT');
    console.log(`import-pilot: ${inserted} inserted, ${skipped} skipped (${file})`);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error('import-pilot failed:', err.message);
  process.exit(1);
});
