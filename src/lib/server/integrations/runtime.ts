/**
 * File: src/lib/server/integrations/runtime.ts
 * Purpose: DB-backed operational config resolved for runtime call sites with
 *          env fallback (lab). Reads cached briefly for hot reload; failures
 *          degrade to env defaults and never break the dashboard.
 * Backlinks: clearml/client.ts, github/client.ts, discord/interactions.ts,
 *            runs/{config,service,delivery}.ts, scheduler/runtime.ts
 */

import { setResolvedClearMlConfig, type ClearMLConfig } from '$lib/server/clearml/client';
import type { DiscordBotConfig } from '$lib/server/discord/config';
import { latestConfigRow, readSecrets, type IntegrationConfigRow } from './store';
import {
  defaultConfigFor,
  validateConfig,
  type ClearMlIntegrationConfig,
  type DiscordIntegrationConfig,
  type GitHubIntegrationConfig,
  type IntegrationName,
} from './types';

const TTL_MS = 1500;
const cache = new Map<IntegrationName, { row: IntegrationConfigRow | null; at: number }>();

export function invalidateIntegrationCache(integration?: IntegrationName): void {
  if (integration) cache.delete(integration);
  else cache.clear();
}

async function cachedRow(integration: IntegrationName): Promise<IntegrationConfigRow | null> {
  const hit = cache.get(integration);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.row;
  let row: IntegrationConfigRow | null = null;
  try {
    row = await latestConfigRow(integration);
  } catch {
    row = null; // DB unavailable: env fallback / fail-closed per operation
  }
  cache.set(integration, { row, at: Date.now() });
  return row;
}

async function cachedConfig<T>(integration: IntegrationName): Promise<{ config: T; row: IntegrationConfigRow | null }> {
  const row = await cachedRow(integration);
  let parsed: unknown = row?.config ?? defaultConfigFor(integration);
  try {
    parsed = validateConfig(integration, parsed);
  } catch {
    parsed = defaultConfigFor(integration);
  }
  return { config: parsed as T, row };
}

export async function runtimeDiscordConfig(): Promise<DiscordIntegrationConfig> {
  return (await cachedConfig<DiscordIntegrationConfig>('discord')).config;
}

export async function runtimeGitHubConfig(): Promise<GitHubIntegrationConfig> {
  return (await cachedConfig<GitHubIntegrationConfig>('github')).config;
}

export async function runtimeClearMlConfig(): Promise<{ config: ClearMlIntegrationConfig; row: IntegrationConfigRow | null }> {
  return cachedConfig<ClearMlIntegrationConfig>('clearml');
}

/** Effective ClearML connection: DB config + encrypted secrets, env fills gaps. */
export async function resolveClearMlConnection(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ClearMLConfig> {
  const { config } = await runtimeClearMlConfig();
  let secrets: Record<string, string> = {};
  try {
    secrets = await readSecrets('clearml', env);
  } catch {
    secrets = {};
  }
  const baseUrl = (config.baseUrl || env.CLEARML_API_HOST || '').trim().replace(/\/+$/, '');
  const accessKey = secrets.accessKey || env.CLEARML_API_ACCESS_KEY || '';
  const secretKey = secrets.secretKey || env.CLEARML_API_SECRET_KEY || '';
  if (!baseUrl || !accessKey || !secretKey) {
    throw new Error(
      'ClearML is not configured. Open Integrations > ClearML to set the host and credentials.',
    );
  }
  const cfg = { baseUrl, accessKey, secretKey };
  setResolvedClearMlConfig(cfg);
  return cfg;
}

/** Effective ClearML project + trusted queue: DB overrides env defaults. */
export async function resolveClearMlTargets(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ project: string; trustedQueue: string }> {
  const { config } = await runtimeClearMlConfig();
  return {
    project: (config.project || env.CLEARML_PROJECT || 'cervantes-compute').trim(),
    trustedQueue: (config.trustedQueue || env.CLEARML_TRUSTED_QUEUE || '').trim(),
  };
}

/** Layer DB Discord config over the env-derived bot config. */
export function mergeDiscordConfig(base: DiscordBotConfig, db: DiscordIntegrationConfig): DiscordBotConfig {
  return {
    ...base,
    allowedChannelIds: db.allowedChannelIds.length > 0 ? db.allowedChannelIds : base.allowedChannelIds,
    submissionsEnabled: base.submissionsEnabled && db.submissionsEnabled,
  };
}
