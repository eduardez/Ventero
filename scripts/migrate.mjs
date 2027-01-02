/**
 * File: scripts/migrate.mjs
 * Purpose: Apply Drizzle SQL migrations at deploy time using runtime-only
 *          dependencies (drizzle-orm + pg). Used by the Helm migration Job;
 *          local `bun run db:migrate` (drizzle-kit) remains unchanged.
 * Backlinks: Dockerfile, deploy/helm/cervantes-compute/templates/migration-job.yaml
 * Last: 2027-01-02
 */

import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: url, max: 1 });
try {
  await migrate(drizzle(pool), { migrationsFolder: process.env.DRIZZLE_MIGRATIONS_DIR || 'drizzle' });
  console.log('migrations applied');
} finally {
  await pool.end();
}
