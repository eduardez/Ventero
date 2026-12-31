/**
 * File: src/lib/server/db.ts
 * Purpose: Database connection pool and query helpers using Drizzle ORM.
 * Backlinks: all server modules in src/lib/server/**, src/routes/api/**
 * Last: 2025-12-30
 */

import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '$lib/db/schema';

export type DbClient = NodePgDatabase<typeof schema> & { $client: Pool };
export type DbTransaction = Parameters<Parameters<DbClient['transaction']>[0]>[0];

// Connection pool — configured via DATABASE_URL
const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgresql://ventero:ventero@localhost:5432/ventero',
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 2000,
});

// Drizzle instance with schema
export const db: DbClient = drizzle(pool, { schema });

// Helper: run in transaction
export async function withTransaction<T>(
  fn: (tx: Parameters<Parameters<DbClient['transaction']>[0]>[0]) => Promise<T>
): Promise<T> {
  return db.transaction(fn);
}

// Health check
export async function checkDbHealth(): Promise<boolean> {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

// Graceful shutdown
export async function closePool(): Promise<void> {
  await pool.end();
}

export { schema };
