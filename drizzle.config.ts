/**
 * File: drizzle.config.ts
 * Purpose: Drizzle Kit configuration for PostgreSQL migrations.
 * Backlinks: src/lib/db/schema.ts
 * Last: 2025-12-30
 */

import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  schema: './src/lib/db/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: {
    url: process.env.DATABASE_URL || 'postgresql://ventero:ventero@localhost:5432/ventero',
  },
});
