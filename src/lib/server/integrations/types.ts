/**
 * File: src/lib/server/integrations/types.ts
 * Purpose: Shared integration identifiers, status enum and Zod schemas for the
 *          non-secret operational config stored per integration.
 * Backlinks: src/lib/server/integrations/store.ts, routes, UI
 */

import { z } from 'zod';

export const INTEGRATIONS = ['discord', 'github', 'clearml'] as const;
export type IntegrationName = (typeof INTEGRATIONS)[number];

export const INTEGRATION_STATUSES = ['CONNECTED', 'NOT_CONFIGURED', 'DEGRADED', 'DISCONNECTED'] as const;
export type IntegrationStatus = (typeof INTEGRATION_STATUSES)[number];

export function isIntegrationName(value: unknown): value is IntegrationName {
  return typeof value === 'string' && (INTEGRATIONS as readonly string[]).includes(value);
}

const decimalId = z.string().regex(/^[0-9]{10,25}$/, 'must be a decimal Discord snowflake ID');
const repoName = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'must be owner/repo');

export const discordChannelProjectSchema = z.object({
  channelId: decimalId,
  project: z.string().min(1).max(64),
});

export const discordNotificationChannelSchema = z.object({
  channelId: decimalId,
  events: z.array(z.string().min(1).max(64)).default(['run.terminal']),
});

export const discordIntegrationConfigSchema = z.object({
  allowedChannelIds: z.array(decimalId).default([]),
  roleMap: z
    .object({
      admin: decimalId.optional(),
      reviewer: decimalId.optional(),
      researcher: decimalId.optional(),
    })
    .default({}),
  channelProjects: z.array(discordChannelProjectSchema).default([]),
  linkedRepos: z
    .array(z.object({ project: z.string().min(1).max(64), repo: repoName }))
    .default([]),
  trainingProfiles: z.array(z.string().min(1).max(64)).default([]),
  executionLimits: z
    .object({
      maxActiveRuns: z.number().int().min(1).max(100).optional(),
      maxRuntimeMinutes: z.number().int().min(1).max(1440).optional(),
      budgetMinutes: z.number().int().min(1).max(10000).optional(),
    })
    .default({}),
  notificationChannels: z.array(discordNotificationChannelSchema).default([]),
  submissionsEnabled: z.boolean().default(true),
  resultPublishing: z
    .object({
      threads: z.boolean().default(true),
      editParent: z.boolean().default(true),
    })
    .default({ threads: true, editParent: true }),
  // Legacy Discord research projects (migrated from config_revisions `discord.projects`).
  projects: z.array(z.record(z.string(), z.unknown())).default([]),
});
export type DiscordIntegrationConfig = z.infer<typeof discordIntegrationConfigSchema>;

const runProfileSchema = z
  .object({
    name: z.string().min(1),
    version: z.string().min(1),
    repositoryId: z.string().min(1),
    githubInstallationId: z.string().min(1),
    image: z.string().min(1),
    imageDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    codeRevision: z.string().min(1),
    entrypoint: z.string().regex(/^[A-Za-z0-9._/-]+$/),
    dataset: z.string().nullable().optional(),
    evaluationContract: z.string().min(1),
    resources: z.object({ cpu: z.number(), ram_gb: z.number(), gpu: z.number() }),
    maxRuntimeMinutes: z.number().int().positive(),
    gpuClass: z.string().min(1),
    clearMlQueue: z.string().min(1),
    executionMode: z.enum(['simulation', 'clearml']),
    baseline: z.record(z.string(), z.number()).optional(),
    primaryMetric: z.string().optional(),
    metricComparable: z.boolean().optional(),
    discordLinkApproved: z.boolean().optional(),
  })
  .passthrough();

const runBindingSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
    guildId: z.string().min(1),
    channelId: decimalId,
    project: z.string().min(1),
    repo: repoName,
    repositoryId: z.string().min(1),
    githubInstallationId: z.string().min(1),
    approvedProfile: z.string().min(1),
    approvedProfileVersion: z.string().min(1),
    budgetMinutes: z.number().int().positive(),
    executionMode: z.enum(['simulation', 'clearml']),
    allowedRoles: z.array(z.enum(['admin', 'reviewer', 'researcher'])).min(1),
    maxActiveRuns: z.number().int().positive(),
  })
  .passthrough();

export const githubIntegrationConfigSchema = z.object({
  repos: z
    .array(
      z.object({
        repo: repoName,
        repositoryId: z.string().optional(),
        installationId: z.string().optional(),
        project: z.string().optional(),
        channelId: decimalId.optional(),
      }),
    )
    .default([]),
  profiles: z.array(runProfileSchema).default([]),
  bindings: z.array(runBindingSchema).default([]),
});
export type GitHubIntegrationConfig = z.infer<typeof githubIntegrationConfigSchema>;

export const clearmlIntegrationConfigSchema = z.object({
  baseUrl: z.string().max(2048).default(''),
  project: z.string().min(1).max(128).default('cervantes-compute'),
  trustedQueue: z.string().max(128).default(''),
  queueProfiles: z
    .array(
      z.object({
        queue: z.string().min(1).max(128),
        profile: z.string().min(1).max(128),
        profileVersion: z.string().max(64).optional(),
      }),
    )
    .default([]),
});
export type ClearMlIntegrationConfig = z.infer<typeof clearmlIntegrationConfigSchema>;

export const integrationConfigSchemas = {
  discord: discordIntegrationConfigSchema,
  github: githubIntegrationConfigSchema,
  clearml: clearmlIntegrationConfigSchema,
} as const;

export function defaultConfigFor(integration: IntegrationName): Record<string, unknown> {
  return integrationConfigSchemas[integration].parse({});
}

export function validateConfig(integration: IntegrationName, value: unknown): Record<string, unknown> {
  return integrationConfigSchemas[integration].parse(value);
}

/** Allowed secret key names per integration (reject arbitrary keys). */
export const INTEGRATION_SECRET_KEYS: Record<IntegrationName, readonly string[]> = {
  discord: [],
  github: [],
  clearml: ['accessKey', 'secretKey'],
};

/** Config URL fields that must pass the SSRF guard before saving. */
export function urlsInConfig(integration: IntegrationName, config: Record<string, unknown>): string[] {
  if (integration === 'clearml' && typeof config.baseUrl === 'string' && config.baseUrl) {
    return [config.baseUrl];
  }
  return [];
}
