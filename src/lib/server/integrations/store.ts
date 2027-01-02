/**
 * File: src/lib/server/integrations/store.ts
 * Purpose: PostgreSQL-backed, versioned, audited integration config and
 *          envelope-encrypted secrets. Config rows are append-only (latest
 *          version wins); revisions record who/when/what changed via key
 *          summaries only. Secrets are write-only from the WebUI and always
 *          reported masked.
 * Backlinks: src/lib/server/integrations/{service,runtime}.ts, routes
 */

import { and, desc, eq, ne } from 'drizzle-orm';
import { db } from '$lib/server/db';
import {
  integrationConfig,
  integrationConfigRevisions,
  integrationSecrets,
} from '$lib/db/schema';
import {
  currentMasterKey,
  maskSecret,
  openSecret,
  rewrapSecret,
  sealSecret,
} from './crypto';
import {
  defaultConfigFor,
  validateConfig,
  type IntegrationName,
  type IntegrationStatus,
} from './types';

export type IntegrationConfigRow = typeof integrationConfig.$inferSelect;
export type IntegrationSecretRow = typeof integrationSecrets.$inferSelect;
export type IntegrationRevisionRow = typeof integrationConfigRevisions.$inferSelect;

const VALID_STATUSES: readonly IntegrationStatus[] = ['CONNECTED', 'NOT_CONFIGURED', 'DEGRADED', 'DISCONNECTED'];

export async function latestConfigRow(integration: IntegrationName): Promise<IntegrationConfigRow | null> {
  const [row] = await db
    .select()
    .from(integrationConfig)
    .where(eq(integrationConfig.integration, integration))
    .orderBy(desc(integrationConfig.version))
    .limit(1);
  return row ?? null;
}

export async function configVersionRow(
  integration: IntegrationName,
  version: number,
): Promise<IntegrationConfigRow | null> {
  const [row] = await db
    .select()
    .from(integrationConfig)
    .where(and(eq(integrationConfig.integration, integration), eq(integrationConfig.version, version)))
    .limit(1);
  return row ?? null;
}

export async function listRevisions(
  integration: IntegrationName,
  limit = 50,
): Promise<IntegrationRevisionRow[]> {
  return db
    .select()
    .from(integrationConfigRevisions)
    .where(eq(integrationConfigRevisions.integration, integration))
    .orderBy(desc(integrationConfigRevisions.created_at), desc(integrationConfigRevisions.version))
    .limit(limit);
}

function changedKeys(previous: Record<string, unknown>, next: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  return [...keys]
    .filter((key) => JSON.stringify(previous[key] ?? null) !== JSON.stringify(next[key] ?? null))
    .sort();
}

export interface SaveConfigResult {
  row: IntegrationConfigRow;
  revision: IntegrationRevisionRow;
  changed: string[];
}

/**
 * Append a new config version. Caller supplies validated config. Status is
 * preserved except: previously CONNECTED becomes DEGRADED (config changed since
 * last verification), and NOT_CONFIGURED remains until verification.
 */
export async function saveConfig(params: {
  integration: IntegrationName;
  config: unknown;
  actor: string;
  changeType?: 'edit' | 'rollback' | 'migrate' | 'initial';
  summary?: Record<string, unknown>;
}): Promise<SaveConfigResult> {
  const { integration, actor } = params;
  const config = validateConfig(integration, params.config);
  const latest = await latestConfigRow(integration);
  const previous = (latest?.config ?? defaultConfigFor(integration)) as Record<string, unknown>;
  const nextVersion = (latest?.version ?? 0) + 1;
  const now = new Date();
  const changed = changedKeys(previous, config);

  let status: IntegrationStatus = (latest?.status as IntegrationStatus) ?? 'NOT_CONFIGURED';
  if (!VALID_STATUSES.includes(status)) status = 'NOT_CONFIGURED';
  if (status === 'CONNECTED' && changed.length > 0 && params.changeType !== 'migrate') status = 'DEGRADED';
  if (!latest) status = 'NOT_CONFIGURED';

  const [row] = await db
    .insert(integrationConfig)
    .values({
      integration,
      version: nextVersion,
      config,
      status,
      status_detail: latest?.status_detail ?? null,
      last_test_at: latest?.last_test_at ?? null,
      last_test_ok: latest?.last_test_ok ?? null,
      updated_by: actor,
      created_at: now,
      updated_at: now,
    })
    .returning();

  const [revision] = await db
    .insert(integrationConfigRevisions)
    .values({
      integration,
      version: nextVersion,
      change_type: params.changeType ?? 'edit',
      changed_by: actor,
      summary: {
        changed_keys: changed,
        ...(params.summary ?? {}),
      },
      created_at: now,
    })
    .returning();

  return { row, revision, changed };
}

/** Restore the non-secret config of a historical revision as a new version. */
export async function rollbackConfig(params: {
  integration: IntegrationName;
  version: number;
  actor: string;
}): Promise<SaveConfigResult> {
  const target = await configVersionRow(params.integration, params.version);
  if (!target) throw new Error(`revision ${params.version} not found for ${params.integration}`);
  return saveConfig({
    integration: params.integration,
    config: target.config,
    actor: params.actor,
    changeType: 'rollback',
    summary: { rolled_back_from: params.version },
  });
}

export async function setStatus(params: {
  integration: IntegrationName;
  status: IntegrationStatus;
  detail?: string | null;
  actor: string;
  testOk?: boolean | null;
  markTest?: boolean;
}): Promise<IntegrationConfigRow> {
  const latest = await latestConfigRow(params.integration);
  if (!latest) throw new Error(`integration ${params.integration} has no config row`);
  const now = new Date();
  const [row] = await db
    .update(integrationConfig)
    .set({
      status: params.status,
      status_detail: params.detail ?? null,
      last_test_at: params.markTest ? now : latest.last_test_at,
      last_test_ok: params.markTest ? (params.testOk ?? null) : latest.last_test_ok,
      updated_by: params.actor,
      updated_at: now,
    })
    .where(eq(integrationConfig.id, latest.id))
    .returning();
  await db.insert(integrationConfigRevisions).values({
    integration: params.integration,
    version: latest.version,
    change_type: 'status',
    changed_by: params.actor,
    summary: { status: params.status, ...(params.detail ? { detail: params.detail } : {}) },
    created_at: now,
  });
  return row;
}

/**
 * Ensure the integration has an initial config row so status/secrets always
 * have a head row. Idempotent.
 */
export async function ensureConfig(
  integration: IntegrationName,
  actor: string,
): Promise<IntegrationConfigRow> {
  const latest = await latestConfigRow(integration);
  if (latest) return latest;
  const { row } = await saveConfig({
    integration,
    config: defaultConfigFor(integration),
    actor,
    changeType: 'initial',
    summary: { initial: true },
  });
  return row;
}

// --- Secrets ---------------------------------------------------------------

export async function listSecretsMasked(integration: IntegrationName): Promise<
  Array<{ key: string; masked: string; version: number; updated_by: string; updated_at: string; key_id: string }>
> {
  const rows = await db
    .select()
    .from(integrationSecrets)
    .where(eq(integrationSecrets.integration, integration))
    .orderBy(integrationSecrets.key);
  return rows.map((r) => ({
    key: r.key,
    masked: r.masked,
    version: r.version,
    updated_by: r.updated_by,
    updated_at: r.updated_at.toISOString(),
    key_id: r.key_id,
  }));
}

export async function putSecret(params: {
  integration: IntegrationName;
  key: string;
  value: string;
  actor: string;
}): Promise<{ key: string; masked: string; version: number }> {
  const sealed = sealSecret(params.value, process.env);
  const now = new Date();
  const [existing] = await db
    .select()
    .from(integrationSecrets)
    .where(
      and(
        eq(integrationSecrets.integration, params.integration),
        eq(integrationSecrets.key, params.key),
      ),
    )
    .limit(1);
  if (existing) {
    const [row] = await db
      .update(integrationSecrets)
      .set({
        version: existing.version + 1,
        masked: sealed.masked,
        key_id: sealed.key_id,
        wrapped_dek: sealed.wrapped_dek,
        wrapped_dek_iv: sealed.wrapped_dek_iv,
        wrapped_dek_tag: sealed.wrapped_dek_tag,
        ciphertext: sealed.ciphertext,
        ciphertext_iv: sealed.ciphertext_iv,
        ciphertext_tag: sealed.ciphertext_tag,
        updated_by: params.actor,
        updated_at: now,
      })
      .where(eq(integrationSecrets.id, existing.id))
      .returning();
    return { key: row.key, masked: row.masked, version: row.version };
  }
  const [row] = await db
    .insert(integrationSecrets)
    .values({
      integration: params.integration,
      key: params.key,
      version: 1,
      masked: sealed.masked,
      key_id: sealed.key_id,
      wrapped_dek: sealed.wrapped_dek,
      wrapped_dek_iv: sealed.wrapped_dek_iv,
      wrapped_dek_tag: sealed.wrapped_dek_tag,
      ciphertext: sealed.ciphertext,
      ciphertext_iv: sealed.ciphertext_iv,
      ciphertext_tag: sealed.ciphertext_tag,
      updated_by: params.actor,
      created_at: now,
      updated_at: now,
    })
    .returning();
  return { key: row.key, masked: row.masked, version: row.version };
}

export async function deleteSecret(params: {
  integration: IntegrationName;
  key: string;
}): Promise<boolean> {
  const result = await db
    .delete(integrationSecrets)
    .where(
      and(
        eq(integrationSecrets.integration, params.integration),
        eq(integrationSecrets.key, params.key),
      ),
    )
    .returning({ id: integrationSecrets.id });
  return result.length > 0;
}

function secretRowToSealed(row: IntegrationSecretRow) {
  return {
    key_id: row.key_id,
    masked: row.masked,
    wrapped_dek: row.wrapped_dek,
    wrapped_dek_iv: row.wrapped_dek_iv,
    wrapped_dek_tag: row.wrapped_dek_tag,
    ciphertext: row.ciphertext,
    ciphertext_iv: row.ciphertext_iv,
    ciphertext_tag: row.ciphertext_tag,
  };
}

/** Decrypt one stored secret server-side. Never expose the return to a client. */
export async function readSecret(
  integration: IntegrationName,
  key: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const [row] = await db
    .select()
    .from(integrationSecrets)
    .where(and(eq(integrationSecrets.integration, integration), eq(integrationSecrets.key, key)))
    .limit(1);
  if (!row) return null;
  return openSecret(secretRowToSealed(row), env);
}

export async function readSecrets(
  integration: IntegrationName,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, string>> {
  const rows = await db
    .select()
    .from(integrationSecrets)
    .where(eq(integrationSecrets.integration, integration));
  const out: Record<string, string> = {};
  for (const row of rows) {
    try {
      out[row.key] = openSecret(secretRowToSealed(row), env);
    } catch {
      // Wrong/missing master key: leave this secret unavailable (fail closed per op).
    }
  }
  return out;
}

/**
 * Re-wrap every stored DEK under the current master key (after rotating
 * VENTERO_MASTER_KEY, with the old key in VENTERO_MASTER_KEY_PREVIOUS).
 * Payload ciphertext is untouched; only the DEK envelope changes.
 */
export async function rotateMasterKey(env: NodeJS.ProcessEnv = process.env): Promise<{ rotated: number; unchanged: number }> {
  const current = currentMasterKey(env);
  const rows = await db.select().from(integrationSecrets);
  let rotated = 0;
  let unchanged = 0;
  for (const row of rows) {
    if (row.key_id === current.id) {
      unchanged += 1;
      continue;
    }
    const next = rewrapSecret(secretRowToSealed(row), env);
    await db
      .update(integrationSecrets)
      .set({
        key_id: next.key_id,
        wrapped_dek: next.wrapped_dek,
        wrapped_dek_iv: next.wrapped_dek_iv,
        wrapped_dek_tag: next.wrapped_dek_tag,
        updated_at: new Date(),
      })
      .where(eq(integrationSecrets.id, row.id));
    rotated += 1;
  }
  return { rotated, unchanged };
}

/** Re-encrypt every secret under the current master key with new DEKs. */
export async function reencryptAllSecrets(env: NodeJS.ProcessEnv = process.env): Promise<{ reencrypted: number }> {
  const rows = await db.select().from(integrationSecrets);
  let reencrypted = 0;
  for (const row of rows) {
    const plaintext = openSecret(secretRowToSealed(row), env);
    const sealed = sealSecret(plaintext, env);
    await db
      .update(integrationSecrets)
      .set({
        key_id: sealed.key_id,
        masked: sealed.masked,
        wrapped_dek: sealed.wrapped_dek,
        wrapped_dek_iv: sealed.wrapped_dek_iv,
        wrapped_dek_tag: sealed.wrapped_dek_tag,
        ciphertext: sealed.ciphertext,
        ciphertext_iv: sealed.ciphertext_iv,
        ciphertext_tag: sealed.ciphertext_tag,
        version: row.version,
        updated_at: new Date(),
      })
      .where(eq(integrationSecrets.id, row.id));
    reencrypted += 1;
  }
  return { reencrypted };
}

export { maskSecret };
