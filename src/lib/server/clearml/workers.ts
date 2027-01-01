/**
 * File: src/lib/server/clearml/workers.ts
 * Purpose: ClearML worker inventory — listing, status, tags and hardware capabilities
 *          derived from reported runtime properties (no host access).
 * Backlinks: consumed by src/routes/api/v1/workers/**, src/lib/server/workers/**
 * Last: 2027-01-01
 */

import { z } from 'zod';
import { ClearMLClient, getClearMLClient, unwrap } from './client';

export const workerRuntimePropertiesSchema = z.object({
  cpu_count: z.number().int().optional(),
  cpu_cores: z.number().int().optional(),
  cpu_vendor: z.string().optional(),
  memory_total: z.number().optional(),
  memory_free: z.number().optional(),
  gpu: z
    .object({
      driver_version: z.string().optional(),
      gpu_count: z.number().int().optional(),
      devices: z.array(z.record(z.string(), z.unknown())).optional(),
    })
    .loose()
    .optional(),
  gpus: z
    .array(
      z.object({
        id: z.union([z.string(), z.number()]).optional(),
        name: z.string().optional(),
        memory_total: z.number().optional(),
        memory_free: z.number().optional(),
        compute_capability: z.string().optional(),
      }).loose()
    )
    .optional(),
}).loose();
export type WorkerRuntimeProperties = z.infer<typeof workerRuntimePropertiesSchema>;

const clearmlWorkerUserSchema = z.union([
  z.string(),
  z.object({ id: z.string().nullable().optional(), name: z.string().nullable().optional() }).loose(),
]);

const clearmlWorkerQueueSchema = z.object({
  id: z.string().nullable().optional(),
  name: z.string().optional(),
  num_tasks: z.number().optional(),
}).loose();

export const clearmlWorkerSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  user: clearmlWorkerUserSchema.nullable().optional(),
  status: z.string().nullable().optional(),
  last_activity: z.string().nullable().optional(),
  last_activity_time: z.string().nullable().optional(),
  last_report_time: z.string().nullable().optional(),
  queues: z.array(clearmlWorkerQueueSchema).optional(),
  register_time: z.string().nullable().optional(),
  register_timeout: z.number().nullable().optional(),
  ip: z.string().nullable().optional(),
  tags: z.array(z.string()).optional(),
  system_tags: z.array(z.string()).optional(),
  runtime_properties: z.union([workerRuntimePropertiesSchema, z.string()]).nullable().optional(),
  system_info: z.record(z.string(), z.unknown()).nullable().optional(),
  company: z.object({ id: z.string().optional(), name: z.string().optional() }).loose().nullable().optional(),
  key: z.string().nullable().optional(),
}).loose().transform((worker) => ({
  ...worker,
  name: worker.name?.trim() || worker.id,
}));
export type ClearMLWorker = z.infer<typeof clearmlWorkerSchema>;

const workerListSchema = unwrap(z.object({ workers: z.array(clearmlWorkerSchema) }).loose());

export interface ListWorkersParams {
  status?: string;
  limit?: number;
  page?: number;
}

export async function listWorkers(
  params: ListWorkersParams = {},
  client: ClearMLClient = getClearMLClient()
): Promise<ClearMLWorker[]> {
  const result = await client.request(
    'workers.get_all',
    {
      status: params.status,
      page: params.page ?? 0,
      page_size: params.limit ?? 100,
      last_activity: true,
    },
    workerListSchema
  );
  return result.workers;
}

export async function getWorker(
  workerId: string,
  client: ClearMLClient = getClearMLClient()
): Promise<ClearMLWorker | null> {
  const workers = await listWorkers({ limit: 500 }, client);
  return workers.find((w) => w.id === workerId) ?? null;
}

export interface WorkerCapabilities {
  worker_id: string;
  status: string;
  cpu_count: number;
  memory_total_bytes: number | null;
  gpu_count: number;
  gpu_names: string[];
  gpu_memory_bytes: number[];
  gpu_compute_capabilities: string[];
  tags: string[];
}

/** Extract a normalized capability record; worker runtime props may be a JSON string. */
export function getWorkerCapabilities(worker: ClearMLWorker): WorkerCapabilities {
  let runtime: WorkerRuntimeProperties = {};
  if (typeof worker.runtime_properties === 'string') {
    try {
      const parsed = workerRuntimePropertiesSchema.safeParse(JSON.parse(worker.runtime_properties));
      if (parsed.success) runtime = parsed.data;
    } catch {
      runtime = {};
    }
  } else if (worker.runtime_properties) {
    runtime = worker.runtime_properties;
  }

  const devices = runtime.gpus ?? runtime.gpu?.devices ?? [];
  const normalizedDevices = devices.map((d) => {
    const name = typeof d.name === 'string' ? d.name : typeof d.model === 'string' ? d.model : '';
    const memory = typeof d.memory_total === 'number' ? d.memory_total : null;
    const cc =
      typeof d.compute_capability === 'string'
        ? d.compute_capability
        : typeof d.compute_capability_major === 'number'
          ? `${d.compute_capability_major}.${typeof d.compute_capability_minor === 'number' ? d.compute_capability_minor : 0}`
          : '';
    return { name, memory, cc };
  });

  return {
    worker_id: worker.id,
    status: worker.status ?? 'unknown',
    cpu_count: runtime.cpu_count ?? runtime.cpu_cores ?? 0,
    memory_total_bytes: typeof runtime.memory_total === 'number' ? runtime.memory_total : null,
    gpu_count: runtime.gpu?.gpu_count ?? normalizedDevices.length,
    gpu_names: normalizedDevices.map((d) => d.name).filter(Boolean),
    gpu_memory_bytes: normalizedDevices.map((d) => d.memory ?? 0),
    gpu_compute_capabilities: normalizedDevices.map((d) => d.cc).filter(Boolean),
    tags: worker.tags ?? [],
  };
}

export async function listWorkerCapabilities(
  client: ClearMLClient = getClearMLClient()
): Promise<WorkerCapabilities[]> {
  const workers = await listWorkers({ limit: 500 }, client);
  return workers.map(getWorkerCapabilities);
}
