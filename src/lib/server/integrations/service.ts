/**
 * File: src/lib/server/integrations/service.ts
 * Purpose: Integration operations above the store: validating+migrating
 *          config, masked views with env-provided bot basics, discovery and
 *          Test connection per integration. Status changes are persisted on the
 *          integration row (one banner state, not toasts). Failures never break
 *          the dashboard; only the dependent operation blocks.
 * Backlinks: store.ts, ssrf.ts, routes/api/v1/integrations/**, runtime.ts
 */

import { desc, eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { configRevisions, runArtifacts } from '$lib/db/schema';
import { recordAudit } from '$lib/server/audit/record';
import { discordBotConfig, isDecimalId } from '$lib/server/discord/config';
import {
  discordRest,
  fetchApplicationIdentity,
  type DiscordMessage,
} from '$lib/server/discord/rest';
import { GitHubClient, GitHubError, getGitHubConfig } from '$lib/server/github/client';
import { ClearMLClient, ClearMLError, getClearMLConfig } from '$lib/server/clearml/client';
import { listProjects } from '$lib/server/clearml/projects';
import { listQueues } from '$lib/server/clearml/queues';
import { listWorkers } from '$lib/server/clearml/workers';
import {
  listRevisions,
  latestConfigRow,
  listSecretsMasked,
  type IntegrationConfigRow,
  readSecrets,
  ensureConfig,
  saveConfig,
  setStatus,
  rollbackConfig,
} from './store';
import { IntegrationUrlError, assertIntegrationUrlAllowed, fetchGuarded } from './ssrf';
import {
  INTEGRATION_STATUSES,
  isIntegrationName,
  validateConfig,
  defaultConfigFor,
  urlsInConfig,
  type ClearMlIntegrationConfig,
  type DiscordIntegrationConfig,
  type GitHubIntegrationConfig,
  type IntegrationName,
  type IntegrationStatus,
} from './types';

export class IntegrationError extends Error {
  constructor(
    message: string,
    readonly status: number = 400,
    readonly code: string = 'integration_error',
  ) {
    super(message);
    this.name = 'IntegrationError';
  }
}

function isStatus(value: unknown): value is IntegrationStatus {
  return typeof value === 'string' && (INTEGRATION_STATUSES as readonly string[]).includes(value);
}

// --- Config read helpers (also used by runtime call sites) -----------------

export async function getConfig<T = Record<string, unknown>>(
  integration: IntegrationName,
): Promise<{ config: T; status: IntegrationStatus; version: number; row: IntegrationConfigRow | null }> {
  const row = await latestConfigRow(integration);
  const parsed = validateConfig(integration, row?.config ?? defaultConfigFor(integration)) as T;
  const status = isStatus(row?.status) ? row!.status : 'NOT_CONFIGURED';
  return { config: parsed, status, version: row?.version ?? 0, row };
}

export async function getDiscordConfig(): Promise<Partial<DiscordIntegrationConfig>> {
  try {
    return (await getConfig<DiscordIntegrationConfig>('discord')).config;
  } catch {
    return {};
  }
}

export async function getGitHubIntegrationConfig(): Promise<Partial<GitHubIntegrationConfig>> {
  try {
    return (await getConfig<GitHubIntegrationConfig>('github')).config;
  } catch {
    return {};
  }
}

export async function getClearMlIntegrationConfig(): Promise<Partial<ClearMlIntegrationConfig>> {
  try {
    return (await getConfig<ClearMlIntegrationConfig>('clearml')).config;
  } catch {
    return {};
  }
}

// --- Status view -----------------------------------------------------------

export interface IntegrationView {
  id: IntegrationName;
  name: string;
  status: IntegrationStatus;
  status_detail: string | null;
  healthy: boolean | null;
  version: number;
  last_test_at: string | null;
  last_test_ok: boolean | null;
  updated_by: string | null;
  updated_at: string | null;
  config: Record<string, unknown>;
  secrets: Array<{ key: string; masked: string; version: number; updated_at: string }>;
  env: Record<string, unknown>;
  integration_link: string;
}

function displayName(integration: IntegrationName): string {
  return integration === 'clearml' ? 'ClearML' : integration === 'github' ? 'GitHub' : 'Discord';
}

/** Env-provided, non-secret basics for read-only display (never credentials). */
export function envBasics(integration: IntegrationName, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  if (integration === 'discord') {
    let bot: Record<string, unknown>;
    try {
      const cfg = discordBotConfig(env);
      bot = {
        application_id: cfg.applicationId,
        guild_id: cfg.guildId,
        interactions_enabled: cfg.interactionsEnabled,
        submissions_env: cfg.submissionsEnabled,
        env_allowed_channels: cfg.allowedChannelIds,
        app_env: cfg.appEnv,
      };
    } catch (e) {
      bot = { error: e instanceof Error ? e.message : 'Discord bot env incomplete' };
    }
    return {
      oauth: {
        client_id: env.DISCORD_CLIENT_ID?.trim() || null,
        guild_id: env.DISCORD_GUILD_ID?.trim() || null,
        configured: Boolean(env.DISCORD_CLIENT_ID && env.DISCORD_CLIENT_SECRET && env.DISCORD_GUILD_ID),
      },
      bot,
      dev_allowlist: {
        application_id: env.DISCORD_DEV_APPLICATION_ID?.trim() || null,
        guild_id: env.DISCORD_DEV_GUILD_ID?.trim() || null,
      },
    };
  }
  if (integration === 'github') {
    try {
      const cfg = getGitHubConfig(env);
      return { configured: true, app_id: cfg.appId, installation_id: cfg.installationId, api_host: cfg.apiHost };
    } catch (e) {
      return { configured: false, error: e instanceof Error ? e.message : 'GitHub App env incomplete' };
    }
  }
  return {
    configured: Boolean(env.CLEARML_API_HOST && env.CLEARML_API_ACCESS_KEY && env.CLEARML_API_SECRET_KEY),
    env_host: env.CLEARML_API_HOST?.trim() || null,
    env_project: env.CLEARML_PROJECT?.trim() || null,
    env_trusted_queue: env.CLEARML_TRUSTED_QUEUE?.trim() || null,
  };
}

export async function getIntegrationView(integration: IntegrationName): Promise<IntegrationView> {
  const { config, status, version, row } = await getConfig(integration);
  const secrets = await listSecretsMasked(integration);
  return {
    id: integration,
    name: displayName(integration),
    status,
    status_detail: row?.status_detail ?? null,
    healthy: row?.last_test_ok ?? null,
    version,
    last_test_at: row?.last_test_at ? row.last_test_at.toISOString() : null,
    last_test_ok: row?.last_test_ok ?? null,
    updated_by: row?.updated_by ?? null,
    updated_at: row?.updated_at ? row.updated_at.toISOString() : null,
    config,
    secrets: secrets.map(({ key, masked, version: v, updated_at }) => ({ key, masked, version: v, updated_at })),
    env: envBasics(integration),
    integration_link: `/integrations?tab=${integration}`,
  };
}

export async function listIntegrationViews(): Promise<IntegrationView[]> {
  const out: IntegrationView[] = [];
  for (const integration of ['discord', 'github', 'clearml'] as const) {
    out.push(await getIntegrationView(integration));
  }
  return out;
}

export async function listIntegrationRevisions(integration: IntegrationName) {
  return listRevisions(integration);
}

// --- Config writes ---------------------------------------------------------

export async function saveIntegrationConfig(params: {
  integration: IntegrationName;
  config: unknown;
  actor: string;
}): Promise<{ view: IntegrationView; changed: string[] }> {
  const { integration, actor } = params;
  if (!isIntegrationName(integration)) throw new IntegrationError('unknown integration', 404);
  const parsed = validateConfigOrThrow(integration, params.config);
  for (const url of urlsInConfig(integration, parsed)) {
    try {
      await assertIntegrationUrlAllowed(url);
    } catch (e) {
      if (e instanceof IntegrationUrlError) throw new IntegrationError(e.message, 422, 'ssrf_rejected');
      throw e;
    }
  }
  const result = await saveConfig({ integration, config: parsed, actor, changeType: 'edit' });
  await recordAudit({
    event_type: 'integration.config_saved',
    user_id: actor,
    detail: { integration, version: result.row.version, changed_keys: result.changed },
  });
  return { view: await getIntegrationView(integration), changed: result.changed };
}

function validateConfigOrThrow(integration: IntegrationName, value: unknown): Record<string, unknown> {
  try {
    return validateConfig(integration, value ?? {});
  } catch (e) {
    throw new IntegrationError(
      `invalid config: ${e instanceof Error ? e.message : String(e)}`,
      422,
      'invalid_config',
    );
  }
}

export async function rollbackIntegrationConfig(params: {
  integration: IntegrationName;
  version: number;
  actor: string;
}): Promise<{ view: IntegrationView }> {
  const { integration, actor } = params;
  let result;
  try {
    result = await rollbackConfig({ integration, version: params.version, actor });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (message.includes('not found')) throw new IntegrationError(message, 404, 'revision_not_found');
    throw e;
  }
  await recordAudit({
    event_type: 'integration.config_rolled_back',
    user_id: actor,
    detail: { integration, from_version: params.version, version: result.row.version },
  });
  return { view: await getIntegrationView(integration) };
}

// --- Discord REST helpers --------------------------------------------------

export interface DiscordChannelSummary {
  id: string;
  name: string;
  type: number;
  parent_id?: string | null;
  position?: number;
}

export interface DiscordRoleSummary {
  id: string;
  name: string;
  color?: number;
  position?: number;
  managed?: boolean;
}

/** List guild channels (bot token from env). Read-only discovery. */
export async function listGuildChannels(
  fetchImpl?: typeof fetch,
): Promise<DiscordChannelSummary[]> {
  const cfg = discordBotConfig();
  const channels = await discordRest<DiscordChannelSummary[]>(`/guilds/${cfg.guildId}/channels`, {
    botToken: cfg.botToken,
    fetchImpl,
  });
  return channels
    .filter((c) => typeof c.id === 'string' && typeof c.name === 'string')
    .map((c) => ({ id: c.id, name: c.name, type: c.type, parent_id: c.parent_id ?? null, position: c.position }))
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
}

export async function listGuildRoles(fetchImpl?: typeof fetch): Promise<DiscordRoleSummary[]> {
  const cfg = discordBotConfig();
  const roles = await discordRest<DiscordRoleSummary[]>(`/guilds/${cfg.guildId}/roles`, {
    botToken: cfg.botToken,
    fetchImpl,
  });
  return roles
    .filter((r) => typeof r.id === 'string' && typeof r.name === 'string')
    .map((r) => ({ id: r.id, name: r.name, color: r.color, position: r.position, managed: r.managed }))
    .sort((a, b) => (b.position ?? 0) - (a.position ?? 0));
}

// --- Test connection -------------------------------------------------------

export interface TestResult {
  integration: IntegrationName;
  ok: boolean;
  status: IntegrationStatus;
  detail: string;
  checks: Record<string, { ok: boolean; detail: string }>;
  contacted_network: boolean;
  duration_ms: number;
  checked_at: string;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Discord bot/OAuth env identity check (bot token -> /oauth2/applications/@me). */
export async function testDiscordConnection(fetchImpl?: typeof fetch): Promise<TestResult> {
  const started = Date.now();
  const now = new Date().toISOString();
  const checks: TestResult['checks'] = {};
  let contacted = false;
  try {
    const cfg = discordBotConfig();
    checks.env = { ok: true, detail: `application ${cfg.applicationId}, guild ${cfg.guildId}` };
    contacted = true;
    const identity = await fetchApplicationIdentity(cfg.botToken, fetchImpl);
    checks.identity = { ok: identity.id === cfg.applicationId, detail: `token resolves to application ${identity.id} (${identity.name})` };
    const ok = checks.identity.ok;
    return {
      integration: 'discord',
      ok,
      status: ok ? 'CONNECTED' : 'DEGRADED',
      detail: ok ? 'Discord bot token and application match' : 'Bot token resolves to a different application',
      checks,
      contacted_network: contacted,
      duration_ms: Date.now() - started,
      checked_at: now,
    };
  } catch (e) {
    checks.env = { ok: false, detail: errorMessage(e) };
    return {
      integration: 'discord',
      ok: false,
      status: 'DISCONNECTED',
      detail: errorMessage(e),
      checks,
      contacted_network: contacted,
      duration_ms: Date.now() - started,
      checked_at: now,
    };
  }
}

/** GitHub App identity check (App JWT -> GET /app). */
export async function testGitHubConnection(fetchImpl?: typeof fetch): Promise<TestResult> {
  const started = Date.now();
  const now = new Date().toISOString();
  const checks: TestResult['checks'] = {};
  let contacted = false;
  try {
    const cfg = getGitHubConfig();
    checks.env = { ok: true, detail: `app ${cfg.appId}, installation ${cfg.installationId}, host ${cfg.apiHost}` };
    const client = new GitHubClient(fetchImpl ?? fetch);
    contacted = true;
    const app = await client.getApp(cfg);
    checks.app = {
      ok: String(app.id) === String(cfg.appId),
      detail: `app slug ${app.slug ?? app.name ?? app.id}`,
    };
    let installationOk = false;
    let installationDetail = 'installation not checked';
    try {
      const inst = await client.getInstallation(cfg);
      installationOk = true;
      installationDetail = `installation ${inst.id} on ${inst.account?.login ?? 'unknown'}`;
    } catch (e) {
      installationDetail = errorMessage(e);
    }
    checks.installation = { ok: installationOk, detail: installationDetail };
    const ok = checks.app.ok && installationOk;
    return {
      integration: 'github',
      ok,
      status: ok ? 'CONNECTED' : 'DEGRADED',
      detail: ok ? 'GitHub App and installation verified' : installationOk ? 'GitHub App identity mismatch' : installationDetail,
      checks,
      contacted_network: contacted,
      duration_ms: Date.now() - started,
      checked_at: now,
    };
  } catch (e) {
    checks.env = { ok: false, detail: errorMessage(e) };
    return {
      integration: 'github',
      ok: false,
      status: 'DISCONNECTED',
      detail: errorMessage(e),
      checks,
      contacted_network: contacted,
      duration_ms: Date.now() - started,
      checked_at: now,
    };
  }
}

/**
 * ClearML connection test: config from DB (baseUrl) + encrypted secrets, with
 * env fallback (lab). URL is SSRF-checked at fetch time; auth.login validates
 * credentials only.
 */
export async function testClearMlConnection(
  fetchImpl?: typeof fetch,
): Promise<TestResult> {
  const started = Date.now();
  const now = new Date().toISOString();
  const checks: TestResult['checks'] = {};
  let contacted = false;
  try {
    const cfgRow = await getClearMlIntegrationConfig();
    const secrets = await readSecrets('clearml');
    let baseUrl = (cfgRow.baseUrl ?? '').trim();
    let accessKey = secrets.accessKey ?? '';
    let secretKey = secrets.secretKey ?? '';
    if (!baseUrl || !accessKey || !secretKey) {
      // Fall back to env credentials/host for lab setups.
      try {
        const envCfg = getClearMLConfig();
        baseUrl = baseUrl || envCfg.baseUrl;
        accessKey = accessKey || envCfg.accessKey;
        secretKey = secretKey || envCfg.secretKey;
      } catch {
        // remain unconfigured
      }
    }
    if (!baseUrl || !accessKey || !secretKey) {
      checks.config = { ok: false, detail: 'ClearML is not configured (baseUrl and credentials required)' };
      return {
        integration: 'clearml',
        ok: false,
        status: 'NOT_CONFIGURED',
        detail: 'ClearML is not configured',
        checks,
        contacted_network: false,
        duration_ms: Date.now() - started,
        checked_at: now,
      };
    }
    try {
      await assertIntegrationUrlAllowed(baseUrl);
    } catch (e) {
      checks.url = { ok: false, detail: errorMessage(e) };
      return {
        integration: 'clearml',
        ok: false,
        status: 'DEGRADED',
        detail: errorMessage(e),
        checks,
        contacted_network: false,
        duration_ms: Date.now() - started,
        checked_at: now,
      };
    }
    checks.config = { ok: true, detail: `host ${baseUrl}` };
    const client = new ClearMLClient({
      config: { baseUrl: baseUrl.replace(/\/+$/, ''), accessKey, secretKey },
      fetchImpl: fetchImpl ?? fetch,
    });
    contacted = true;
    await client.requestText('auth.login', {}, { unauthenticated: false });
    checks.auth = { ok: true, detail: 'auth.login succeeded' };
    return {
      integration: 'clearml',
      ok: true,
      status: 'CONNECTED',
      detail: 'ClearML credentials verified',
      checks,
      contacted_network: contacted,
      duration_ms: Date.now() - started,
      checked_at: now,
    };
  } catch (e) {
    checks.auth = { ok: false, detail: errorMessage(e) };
    return {
      integration: 'clearml',
      ok: false,
      status: e instanceof ClearMLError && e.status === 401 ? 'DISCONNECTED' : 'DEGRADED',
      detail: errorMessage(e),
      checks,
      contacted_network: contacted,
      duration_ms: Date.now() - started,
      checked_at: now,
    };
  }
}

export async function runConnectionTest(
  integration: IntegrationName,
  actor: string,
  fetchImpl?: typeof fetch,
): Promise<TestResult> {
  const result =
    integration === 'discord'
      ? await testDiscordConnection(fetchImpl)
      : integration === 'github'
        ? await testGitHubConnection(fetchImpl)
        : await testClearMlConnection(fetchImpl);
  if (isIntegrationName(integration)) {
    await ensureConfig(integration, actor);
    await setStatus({
      integration,
      status: result.status,
      detail: result.detail.slice(0, 500),
      actor,
      testOk: result.ok,
      markTest: true,
    });
    await recordAudit({
      event_type: 'integration.test_connection',
      user_id: actor,
      severity: result.ok ? 'INFO' : 'WARNING',
      detail: { integration, ok: result.ok, status: result.status, detail: result.detail.slice(0, 300) },
    });
  }
  return result;
}

// --- Discovery -------------------------------------------------------------

export interface ClearMlDiscovery {
  projects: Array<{ id: string; name: string }>;
  queues: Array<{ id: string; name: string; task_count?: number | null }>;
  workers: Array<{ id: string; name: string; status?: string; queues: string[] }>;
}

/** Discover ClearML projects/queues/workers for the pickers (read-only). */
export async function discoverClearMl(fetchImpl?: typeof fetch): Promise<ClearMlDiscovery> {
  const cfgRow = await getClearMlIntegrationConfig();
  const secrets = await readSecrets('clearml');
  let baseUrl = (cfgRow.baseUrl ?? '').trim();
  let accessKey = secrets.accessKey ?? '';
  let secretKey = secrets.secretKey ?? '';
  if (!baseUrl || !accessKey || !secretKey) {
    const envCfg = getClearMLConfig();
    baseUrl = baseUrl || envCfg.baseUrl;
    accessKey = accessKey || envCfg.accessKey;
    secretKey = secretKey || envCfg.secretKey;
  }
  await assertIntegrationUrlAllowed(baseUrl);
  const client = new ClearMLClient({
    config: { baseUrl: baseUrl.replace(/\/+$/, ''), accessKey, secretKey },
    fetchImpl: fetchImpl ?? fetch,
  });
  const [projects, queues, workers] = await Promise.all([
    listProjects({ limit: 100 }, client),
    listQueues(client),
    listWorkers({ limit: 200 }, client),
  ]);
  return {
    projects: projects.map((p) => ({ id: p.id, name: p.name })),
    queues: queues.map((q) => ({ id: q.id, name: q.name, task_count: q.task_count ?? null })),
    workers: workers.map((w) => ({
      id: w.id,
      name: w.name,
      ...(w.status ? { status: w.status } : {}),
      queues: (w.queues ?? []).map((q) => q.name).filter((n): n is string => typeof n === 'string'),
    })),
  };
}

export interface GitHubInstallationRepo {
  id: string;
  full_name: string;
}

export interface GitHubDiscovery {
  installations: Array<{ id: string; account?: string; repos: GitHubInstallationRepo[] }>;
}

/** Discover repos authorized for this GitHub App installation (installations API). */
export async function discoverGitHub(fetchImpl?: typeof fetch): Promise<GitHubDiscovery> {
  const cfg = getGitHubConfig();
  const client = new GitHubClient(fetchImpl ?? fetch);
  const installations = await client.listInstallations(cfg);
  const out: GitHubDiscovery['installations'] = [];
  for (const inst of installations) {
    const repos = await client.listInstallationRepositories(cfg, String(inst.id));
    out.push({
      id: String(inst.id),
      account: inst.account?.login,
      repos: repos.map((r) => ({ id: String(r.id), full_name: r.full_name })),
    });
  }
  return { installations: out };
}

// --- Approved artifacts (manage from GitHub tab) ---------------------------

export async function listApprovedArtifacts(limit = 100) {
  const rows = await db
    .select()
    .from(runArtifacts)
    .orderBy(desc(runArtifacts.created_at))
    .limit(limit);
  return rows.map((r) => ({
    id: r.id,
    profile_name: r.profile_name,
    profile_version: r.profile_version,
    repository_id: r.repository_id,
    commit_sha: r.commit_sha,
    image_digest: r.image_digest,
    code_revision: r.code_revision,
    approved_by: r.approved_by,
    approved_at: r.approved_at ? r.approved_at.toISOString() : null,
    revoked_at: r.revoked_at ? r.revoked_at.toISOString() : null,
    created_at: r.created_at.toISOString(),
  }));
}

export async function revokeApprovedArtifact(id: string, actor: string): Promise<boolean> {
  const rows = await db
    .update(runArtifacts)
    .set({ revoked_at: new Date() })
    .where(eq(runArtifacts.id, id))
    .returning({ id: runArtifacts.id });
  if (rows.length === 0) return false;
  await recordAudit({
    event_type: 'integration.artifact_revoked',
    user_id: actor,
    detail: { artifact_id: id },
  });
  return true;
}

// --- Notifications for dependency failures ---------------------------------

/** Build a clear, per-integration error for dependent operations. */
export function integrationUnavailable(integration: IntegrationName): IntegrationError {
  return new IntegrationError(
    `${displayName(integration)} is not configured. Open Integrations (${displayName(integration)} tab) to configure it.`,
    503,
    'integration_not_configured',
  );
}



// --- Legacy env/config_revisions migration --------------------------------

function legacyValue(raw: unknown): unknown {
  return raw;
}

/**
 * Idempotent one-time import of operational config from legacy `config_revisions`
 * rows (runs.profiles, runs.projects, discord.projects, discord.submissions)
 * plus env defaults (CLEARML_PROJECT/CLEARML_TRUSTED_QUEUE, GITHUB repo allowlist)
 * into `integration_config`. Skips any integration that already has a config
 * row; never reads or writes credentials and never logs secret values.
 */
export async function migrateLegacyIntegrations(
  actor: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ migrated: IntegrationName[]; skipped: IntegrationName[] }> {
  const migrated: IntegrationName[] = [];
  const skipped: IntegrationName[] = [];
  const legacyRows = await db.select().from(configRevisions).orderBy(desc(configRevisions.applied_at));
  const latest = new Map<string, unknown>();
  for (const row of legacyRows) {
    if (!latest.has(row.config_key)) latest.set(row.config_key, legacyValue(row.value));
  }

  const existing = new Map<IntegrationName, boolean>();
  for (const name of ['discord', 'github', 'clearml'] as const) {
    existing.set(name, (await latestConfigRow(name)) !== null);
  }

  // Discord: submissions switch + project/channel associations.
  if (existing.get('discord')) {
    skipped.push('discord');
  } else {
    const submissions = latest.get('discord.submissions') as { enabled?: unknown } | undefined;
    const projectsRaw = latest.get('discord.projects') as { projects?: unknown[] } | undefined;
    const projects = Array.isArray(projectsRaw?.projects) ? (projectsRaw!.projects as Array<Record<string, unknown>>) : [];
    const channelProjects = projects
      .filter((p) => typeof p.channelId === 'string' && typeof p.project === 'string')
      .map((p) => ({ channelId: String(p.channelId), project: String(p.project) }));
    const allowedChannelIds = [...new Set(channelProjects.map((p) => p.channelId))];
    await saveConfig({
      integration: 'discord',
      actor,
      changeType: 'migrate',
      summary: { source: 'config_revisions', keys: ['discord.projects', 'discord.submissions'] },
      config: {
        ...defaultConfigFor('discord'),
        submissionsEnabled: typeof submissions?.enabled === 'boolean' ? submissions.enabled : true,
        projects,
        channelProjects,
        allowedChannelIds,
      },
    });
    migrated.push('discord');
  }

  // GitHub: run profiles, project bindings (repo→project/channel) and repo list.
  if (existing.get('github')) {
    skipped.push('github');
  } else {
    const profilesRaw = latest.get('runs.profiles') as { profiles?: unknown[] } | undefined;
    const bindingsRaw = latest.get('runs.projects') as { projects?: unknown[] } | undefined;
    const profiles = Array.isArray(profilesRaw?.profiles) ? profilesRaw!.profiles : [];
    const bindings = Array.isArray(bindingsRaw?.projects) ? bindingsRaw!.projects : [];
    const repos = bindings
      .filter((b): b is Record<string, unknown> => Boolean(b) && typeof b === 'object')
      .filter((b) => typeof b.repo === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(b.repo as string))
      .map((b) => ({
        repo: String(b.repo),
        ...(typeof b.repositoryId === 'string' ? { repositoryId: b.repositoryId } : {}),
        ...(typeof b.githubInstallationId === 'string' ? { installationId: b.githubInstallationId } : {}),
        ...(typeof b.project === 'string' ? { project: b.project } : {}),
        ...(typeof b.channelId === 'string' ? { channelId: b.channelId } : {}),
      }));
    const parsed = validateConfig('github', { repos, profiles, bindings });
    await saveConfig({
      integration: 'github',
      actor,
      changeType: 'migrate',
      summary: { source: 'config_revisions', keys: ['runs.profiles', 'runs.projects'] },
      config: parsed,
    });
    migrated.push('github');
  }

  // ClearML: queue→profile bindings from runs.projects + env host/project defaults.
  if (existing.get('clearml')) {
    skipped.push('clearml');
  } else {
    const bindingsRaw = latest.get('runs.projects') as { projects?: unknown[] } | undefined;
    const bindings = Array.isArray(bindingsRaw?.projects) ? bindingsRaw!.projects : [];
    const queueProfiles = bindings
      .filter((b): b is Record<string, unknown> => Boolean(b) && typeof b === 'object')
      .filter((b) => typeof b.approvedProfile === 'string' && b.executionMode === 'clearml')
      .map((b) => ({
        queue: typeof b.clearMlQueue === 'string' ? b.clearMlQueue : (env.CLEARML_TRUSTED_QUEUE?.trim() || 'default'),
        profile: String(b.approvedProfile),
        ...(typeof b.approvedProfileVersion === 'string' ? { profileVersion: b.approvedProfileVersion } : {}),
      }))
      .filter((q) => q.queue.length > 0);
    const config = validateConfig('clearml', {
      baseUrl: env.CLEARML_API_HOST?.trim() || '',
      project: env.CLEARML_PROJECT?.trim() || 'cervantes-compute',
      trustedQueue: env.CLEARML_TRUSTED_QUEUE?.trim() || '',
      queueProfiles,
    });
    await saveConfig({
      integration: 'clearml',
      actor,
      changeType: 'migrate',
      summary: { source: 'env+config_revisions', keys: ['runs.projects', 'CLEARML_PROJECT', 'CLEARML_TRUSTED_QUEUE'] },
      config,
    });
    migrated.push('clearml');
  }

  return { migrated, skipped };
}

export { GitHubError };
