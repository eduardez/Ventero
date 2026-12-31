/**
 * File: src/lib/server/clearml/projects.ts
 * Purpose: ClearML project listing and lookup (REST auth.get_projects / projects.get_all).
 * Backlinks: consumed by src/lib/server/clearml/{tasks,queues}.ts, src/routes/api/**
 * Last: 2025-12-30
 */

import { z } from 'zod';
import { ClearMLClient, getClearMLClient, unwrap } from './client';

export const clearmlProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable().optional(),
  default_output_destination: z.string().nullable().optional(),
}).loose();
export type ClearMLProject = z.infer<typeof clearmlProjectSchema>;

const projectListSchema = unwrap(z.object({ projects: z.array(clearmlProjectSchema) }).loose());

export interface ListProjectsParams {
  name?: string;
  limit?: number;
  page?: number;
  only_fields?: string[];
}

export async function listProjects(
  params: ListProjectsParams = {},
  client: ClearMLClient = getClearMLClient()
): Promise<ClearMLProject[]> {
  const result = await client.request(
    'projects.get_all',
    {
      name: params.name,
      page: params.page ?? 0,
      page_size: params.limit ?? 100,
      only_fields: params.only_fields ?? ['id', 'name', 'description', 'default_output_destination'],
      order_by: '-last_update',
    },
    projectListSchema
  );
  return result.projects;
}

export async function getProjectByName(
  name: string,
  client: ClearMLClient = getClearMLClient()
): Promise<ClearMLProject | null> {
  const projects = await listProjects({ name, limit: 10 }, client);
  return projects.find((p) => p.name === name) ?? null;
}

const createProjectResponseSchema = unwrap(z.object({ id: z.string() }).loose());

export async function createProject(
  name: string,
  client: ClearMLClient = getClearMLClient()
): Promise<ClearMLProject> {
  const created = await client.request(
    'projects.create',
    { project_name: name },
    createProjectResponseSchema
  );
  return { id: created.id, name, description: null, default_output_destination: null };
}

export async function getOrCreateProject(
  name: string,
  client: ClearMLClient = getClearMLClient()
): Promise<ClearMLProject> {
  const existing = await getProjectByName(name, client);
  return existing ?? createProject(name, client);
}
