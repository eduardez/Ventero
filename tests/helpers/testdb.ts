/**
 * File: tests/helpers/testdb.ts
 * Purpose: Fail-closed test database guard. Resolves DATABASE_URL from the
 *          process env or the repo .env (no silent localhost fallback), throws
 *          unless the target is a local (localhost/127.0.0.1/::1) database
 *          whose name is not 'production', then exports it to
 *          process.env.DATABASE_URL at module load so $lib/server/db imported
 *          after this helper connects to the validated database.
 * Backlinks: tests/workers-reconcile.test.ts
 * Last: 2027-01-02
 */

import fs from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';

const LOCAL_HOSTS: Record<string, true> = {
  localhost: true,
  '127.0.0.1': true,
  '::1': true,
  '[::1]': true,
};

function envFileUrl(): string | undefined {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return undefined;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = /^\s*DATABASE_URL\s*=\s*(.+?)\s*$/.exec(line);
    if (match) return match[1].replace(/^['"]|['"]$/g, '');
  }
  return undefined;
}

/** Resolve and validate the test DB URL. Throws when unsafe or missing. */
export function testDbUrl(): string {
  const raw = process.env.DATABASE_URL ?? envFileUrl();
  if (!raw) throw new Error('testdb: DATABASE_URL missing (fail closed)');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('testdb: DATABASE_URL is not a valid URL (fail closed)');
  }
  if (!LOCAL_HOSTS[url.hostname]) {
    throw new Error(`testdb: refusing non-local host ${url.hostname} (fail closed)`);
  }
  const dbName = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!dbName || dbName.toLowerCase() === 'production') {
    throw new Error(`testdb: refusing database name '${dbName}' (fail closed)`);
  }
  return raw;
}

// Importing this helper validates and pins DATABASE_URL before any server
// module (e.g. $lib/server/db) reads it. Import it FIRST in DB test files.
process.env.DATABASE_URL = testDbUrl();

/** Open a validated test DB client. Caller closes it. */
export async function connectTestDb(): Promise<Client> {
  const client = new Client({ connectionString: testDbUrl(), connectionTimeoutMillis: 2000 });
  await client.connect();
  return client;
}
