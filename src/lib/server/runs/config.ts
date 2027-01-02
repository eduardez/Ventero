/**
 * File: src/lib/server/runs/config.ts
 * Purpose: Versioned run profiles and project/channel bindings from trusted
 *          PostgreSQL operational config (`runs.projects`, `runs.profiles`).
 *          Missing or invalid config is empty (fail-closed).
 * Backlinks: src/lib/server/runs/policy.ts, src/lib/server/runs/service.ts,
 *            docs/discord/github-clearml.md
 * Last: 2027-01-01
 */

import { desc, eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { configRevisions } from '$lib/db/schema';
import type { Role } from '$lib/schemas/domain';
import type { ExecutionMode } from '$lib/server/execution/mode';

/** Configured run mode: canonical ClearML or explicit DEV simulation. Maritornes is never a mode. */
export type RunExecutionMode = ExecutionMode;

export function isRunExecutionMode(value: unknown): value is RunExecutionMode {
  return value === 'simulation' || value === 'clearml';
}

export interface RunProfile {
  name: string;
  version: string;
  repositoryId: string;
  githubInstallationId: string;
  image: string;
  imageDigest: string;
  codeRevision: string;
  entrypoint: string;
  dataset: string | null;
  evaluationContract: string;
  resources: { cpu: number; ram_gb: number; gpu: number };
  maxRuntimeMinutes: number;
  gpuClass: string;
  clearMlQueue: string;
  executionMode: RunExecutionMode;
  baseline?: Record<string, number>;
  primaryMetric?: string;
  metricComparable?: boolean;
  discordLinkApproved?: boolean;
  /** Publish a bounded, sanitized log excerpt in the public PR comment. Default false. */
  logExcerptPublic?: boolean;
}

export interface RunProjectBinding {
  id: string;
  guildId: string;
  channelId: string;
  project: string;
  repo: string;
  repositoryId: string;
  githubInstallationId: string;
  approvedProfile: string;
  approvedProfileVersion: string;
  budgetMinutes: number;
  executionMode: RunExecutionMode;
  allowedRoles: Role[];
  maxActiveRuns: number;
}

async function latestConfigValue(key: string): Promise<unknown> {
  const [row] = await db
    .select({ value: configRevisions.value })
    .from(configRevisions)
    .where(eq(configRevisions.config_key, key))
    .orderBy(desc(configRevisions.applied_at))
    .limit(1);
  return row?.value ?? null;
}

export async function loadRunProfiles(): Promise<RunProfile[]> {
  const raw = await latestConfigValue('runs.profiles');
  const list =
    raw && typeof raw === 'object' && Array.isArray((raw as { profiles?: unknown }).profiles)
      ? (raw as { profiles: unknown[] }).profiles
      : [];
  const profiles: RunProfile[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const name = typeof r.name === 'string' ? r.name.trim() : '';
    const version = typeof r.version === 'string' ? r.version.trim() : '';
    const repositoryId = typeof r.repositoryId === 'string' ? r.repositoryId.trim() : '';
    const githubInstallationId = typeof r.githubInstallationId === 'string' ? r.githubInstallationId.trim() : '';
    if (!name || !version || !repositoryId || !githubInstallationId) continue;
    if (
      typeof r.image !== 'string' ||
      typeof r.imageDigest !== 'string' ||
      !/^sha256:[0-9a-f]{64}$/.test(r.imageDigest) ||
      typeof r.codeRevision !== 'string' ||
      typeof r.entrypoint !== 'string' ||
      !/^[A-Za-z0-9._/-]+$/.test(r.entrypoint) ||
      r.entrypoint.startsWith('/') ||
      r.entrypoint.includes('..') ||
      typeof r.evaluationContract !== 'string' ||
      typeof r.gpuClass !== 'string' ||
      typeof r.clearMlQueue !== 'string' ||
      !r.clearMlQueue.trim()
    ) {
      continue;
    }
    // Only canonical ClearML or explicit DEV simulation. Legacy `maritornes`
    // config rows fail closed and need a new reviewed revision.
    const mode = r.executionMode;
    if (!isRunExecutionMode(mode)) continue;
    const resourcesRaw = r.resources && typeof r.resources === 'object' ? (r.resources as Record<string, unknown>) : {};
    const cpu = Number(resourcesRaw.cpu ?? 0);
    const ram = Number(resourcesRaw.ram_gb ?? 0);
    const gpu = Number(resourcesRaw.gpu ?? 0);
    const maxRuntimeMinutes = Number(r.maxRuntimeMinutes ?? 0);
    if (![cpu, ram, gpu, maxRuntimeMinutes].every((n) => Number.isFinite(n) && n > 0)) continue;
    const baseline =
      r.baseline && typeof r.baseline === 'object' && !Array.isArray(r.baseline)
        ? Object.fromEntries(
            Object.entries(r.baseline as Record<string, unknown>).filter(
              (entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]),
            ),
          )
        : undefined;
    profiles.push({
      name,
      version,
      repositoryId,
      githubInstallationId,
      image: r.image,
      imageDigest: r.imageDigest,
      codeRevision: r.codeRevision,
      entrypoint: r.entrypoint,
      dataset: typeof r.dataset === 'string' ? r.dataset : null,
      evaluationContract: r.evaluationContract,
      resources: { cpu: Math.trunc(cpu), ram_gb: Math.trunc(ram), gpu: Math.trunc(gpu) },
      maxRuntimeMinutes: Math.trunc(maxRuntimeMinutes),
      gpuClass: r.gpuClass,
      clearMlQueue: r.clearMlQueue,
      executionMode: mode,
      baseline,
      primaryMetric: typeof r.primaryMetric === 'string' && r.primaryMetric ? r.primaryMetric : undefined,
      metricComparable: r.metricComparable === true,
      discordLinkApproved: r.discordLinkApproved === true,
      logExcerptPublic: r.logExcerptPublic === true,
    });
  }
  return profiles;
}

export async function loadRunProjectBindings(): Promise<RunProjectBinding[]> {
  const raw = await latestConfigValue('runs.projects');
  const list =
    raw && typeof raw === 'object' && Array.isArray((raw as { projects?: unknown }).projects)
      ? (raw as { projects: unknown[] }).projects
      : [];
  const out: RunProjectBinding[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const id = typeof r.id === 'string' ? r.id.trim() : '';
    const guildId = typeof r.guildId === 'string' ? r.guildId.trim() : '';
    const channelId = typeof r.channelId === 'string' ? r.channelId.trim() : '';
    const project = typeof r.project === 'string' ? r.project.trim() : id;
    const repo = typeof r.repo === 'string' ? r.repo.trim() : '';
    const repositoryId = typeof r.repositoryId === 'string' ? r.repositoryId.trim() : '';
    const githubInstallationId = typeof r.githubInstallationId === 'string' ? r.githubInstallationId.trim() : '';
    const approvedProfile = typeof r.approvedProfile === 'string' ? r.approvedProfile.trim() : '';
    const approvedProfileVersion = typeof r.approvedProfileVersion === 'string' ? r.approvedProfileVersion.trim() : '';
    const mode = r.executionMode;
    if (
      !/^[a-z0-9][a-z0-9-]{0,31}$/.test(id) ||
      !guildId ||
      !channelId ||
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
      !repositoryId ||
      !githubInstallationId ||
      !approvedProfile ||
      !approvedProfileVersion ||
      !isRunExecutionMode(mode)
    ) {
      continue;
    }
    const budget = Number(r.budgetMinutes ?? 0);
    const maxActive = Number(r.maxActiveRuns ?? 0);
    if (!Number.isFinite(budget) || budget <= 0 || !Number.isFinite(maxActive) || maxActive <= 0) continue;
    const rolesRaw = Array.isArray(r.allowedRoles) ? r.allowedRoles : [];
    const allowedRoles = rolesRaw.filter((role): role is Role =>
      role === 'admin' || role === 'reviewer' || role === 'researcher',
    );
    if (allowedRoles.length === 0) continue;
    out.push({
      id,
      guildId,
      channelId,
      project,
      repo,
      repositoryId,
      githubInstallationId,
      approvedProfile,
      approvedProfileVersion,
      budgetMinutes: Math.trunc(budget),
      executionMode: mode,
      allowedRoles,
      maxActiveRuns: Math.trunc(maxActive),
    });
  }
  return out;
}

export function profileForBinding(bindings: RunProjectBinding, profiles: readonly RunProfile[]): RunProfile | null {
  const found =
    profiles.find(
      (p) =>
        p.name === bindings.approvedProfile &&
        p.version === bindings.approvedProfileVersion &&
        p.repositoryId === bindings.repositoryId &&
        p.githubInstallationId === bindings.githubInstallationId &&
        p.executionMode === bindings.executionMode,
    ) ?? null;
  if (found && (!found.clearMlQueue.trim() || !isRunExecutionMode(found.executionMode))) return null;
  return found;
}

export async function matchRunProject(guildId: string, channelId: string): Promise<RunProjectBinding | null> {
  const bindings = await loadRunProjectBindings();
  return bindings.find((b) => b.guildId === guildId && b.channelId === channelId) ?? null;
}
