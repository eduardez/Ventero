/**
 * File: src/lib/server/clearml/artifacts.ts
 * Purpose: ClearML task artifacts — metadata only (names, URIs, hashes, sizes).
 *          Never proxies artifact content; MVP stores references, not downloads.
 * Backlinks: consumed by src/routes/api/v1/jobs/[id]/artifacts
 * Last: 2025-12-30
 */

import { z } from 'zod';
import { ClearMLClient, getClearMLClient, unwrap } from './client';

export const clearmlArtifactSchema = z.object({
  key: z.string(),
  type: z.string().nullable().optional(),
  uri: z.string().nullable().optional(),
  hash: z.string().nullable().optional(),
  size: z.number().nullable().optional(),
  timestamp: z.string().nullable().optional(),
  mode: z.string().nullable().optional(),
  preview: z.union([z.string(), z.number()]).nullable().optional(),
}).loose();
export type ClearMLArtifact = z.infer<typeof clearmlArtifactSchema>;

const artifactListSchema = unwrap(z.object({ artifacts: z.array(clearmlArtifactSchema) }).loose());

export interface GetArtifactsParams {
  /** Filter by artifact key; omit for all. */
  key?: string;
}

/**
 * List artifacts attached to a task.
 * Endpoint: `tasks.get_task_artifacts` (SDK `task.get_reported_artifacts`).
 */
export async function getTaskArtifacts(
  taskId: string,
  params: GetArtifactsParams = {},
  client: ClearMLClient = getClearMLClient()
): Promise<ClearMLArtifact[]> {
  const result = await client.request(
    'tasks.get_task_artifacts',
    {
      task: taskId,
      ...(params.key ? { key: params.key } : {}),
    },
    artifactListSchema
  );
  return result.artifacts;
}

/** Normalize artifact metadata for storage in artifact_references. */
export interface ArtifactReference {
  key: string;
  type: string | null;
  uri: string | null;
  hash: string | null;
  size: number | null;
  timestamp: string | null;
}

export function toArtifactReference(artifact: ClearMLArtifact): ArtifactReference {
  return {
    key: artifact.key,
    type: artifact.type ?? null,
    uri: artifact.uri ?? null,
    hash: artifact.hash ?? null,
    size: typeof artifact.size === 'number' ? artifact.size : null,
    timestamp: artifact.timestamp ?? null,
  };
}
