/**
 * File: src/lib/server/discord/projects.ts
 * Purpose: Project/channel policy, role-to-project access and quota resolution
 *          for Discord research commands. Reads PostgreSQL operational config
 *          (`discord.projects`, `quota.defaults`, `discord.submissions`).
 * Backlinks: src/lib/server/discord/research.ts, src/lib/server/discord/interactions.ts,
 *            src/routes/api/v1/discord/**
 * Last: 2027-01-01
 */

import { desc, eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { configRevisions } from '$lib/db/schema';
import type { Role } from '$lib/schemas/domain';

export interface ProjectPolicy {
  id: string;
  repo: string;
  templates: string[];
  templateVersions: Record<string, string>;
  datasets: string[];
  allowedRoles: Role[];
  allowedChannelIds: string[];
  maxActiveJobs: number;
  maxRuntimeMinutes: number;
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

function strArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function positiveInt(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
}

/** Load project policy from PostgreSQL config. Missing/invalid policy is empty (fail closed). */
export async function loadProjects(): Promise<ProjectPolicy[]> {
  const raw = await latestConfigValue('discord.projects');
  const list = raw && typeof raw === 'object' && Array.isArray((raw as { projects?: unknown }).projects)
    ? (raw as { projects: unknown[] }).projects
    : [];
  const projects: ProjectPolicy[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const repo = typeof rec.repo === 'string' ? rec.repo.trim() : '';
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id) || !repo) continue;
    const roles = strArray(rec.allowedRoles).filter((r): r is Role =>
      ['admin', 'reviewer', 'researcher'].includes(r),
    );
    const versionsRaw = rec.templateVersions;
    const templateVersions: Record<string, string> = {};
    if (versionsRaw && typeof versionsRaw === 'object' && !Array.isArray(versionsRaw)) {
      for (const [name, version] of Object.entries(versionsRaw as Record<string, unknown>)) {
        if (typeof version === 'string' && version.trim()) templateVersions[name] = version.trim();
      }
    }
    projects.push({
      id,
      repo,
      templates: strArray(rec.templates),
      templateVersions,
      datasets: strArray(rec.datasets),
      allowedRoles: roles.length ? roles : ['researcher'],
      allowedChannelIds: strArray(rec.allowedChannelIds),
      maxActiveJobs: positiveInt(rec.maxActiveJobs, 2),
      maxRuntimeMinutes: positiveInt(rec.maxRuntimeMinutes, 5),
    });
  }
  return projects;
}

export function projectsForRoles(projects: readonly ProjectPolicy[], roles: readonly Role[]): ProjectPolicy[] {
  return projects.filter((p) => p.allowedRoles.some((r) => roles.includes(r)));
}

export function channelAllowed(project: ProjectPolicy, channelId: string): boolean {
  return project.allowedChannelIds.length === 0 || project.allowedChannelIds.includes(channelId);
}

/** Kill switch and availability: env flag AND operational config. */
export async function submissionsEnabled(envValue: boolean): Promise<boolean> {
  if (!envValue) return false;
  const raw = await latestConfigValue('discord.submissions');
  if (raw && typeof raw === 'object' && (raw as { enabled?: unknown }).enabled === false) return false;
  return true;
}

/** Mark the kill switch state in operational config (admin-only route calls this). */
export async function setSubmissionsSwitch(enabled: boolean, actor: string): Promise<void> {
  const [latest] = await db
    .select({ version: configRevisions.version })
    .from(configRevisions)
    .where(eq(configRevisions.config_key, 'discord.submissions'))
    .orderBy(desc(configRevisions.applied_at))
    .limit(1);
  const next = (Number.parseInt((latest?.version ?? '0').replace(/^v/, ''), 10) || 0) + 1;
  await db.insert(configRevisions).values({
    config_key: 'discord.submissions',
    value: { enabled },
    version: String(next),
    applied_by: actor,
    applied_at: new Date(),
  });
}
