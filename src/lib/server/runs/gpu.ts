/**
 * File: src/lib/server/runs/gpu.ts
 * Purpose: Correlate an admitted ClearML task with the worker and GPU inventory
 *          Ventero already trusts: Maritornes heartbeat/inventory and ClearML
 *          worker discovery. Read-only; no assignment decision is made here.
 * Backlinks: src/lib/server/runs/service.ts, src/lib/server/workers/capabilities.ts
 * Last: 2027-01-01
 */

import { eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { workers } from '$lib/db/schema';
import type { ClearMLTask } from '$lib/server/clearml/tasks';

export interface TaskGpuEvidence {
  clearml_worker: string | null;
  worker_name: string | null;
  queue: string | null;
  gpu_names: string[];
  gpu_memory_mb: number[];
  gpu_uuids: string[];
  source: 'ventero-inventory' | 'clearml-worker' | 'none';
}

const UUID_RE = /^GPU-[A-Za-z0-9-]+$/;

/** Read worker GPU data by ClearML worker id, then local ClearML id, then name. */
export async function gpuEvidenceForTask(task: Pick<ClearMLTask, 'worker' | 'queue'>): Promise<TaskGpuEvidence> {
  const remote = task.worker?.trim() || '';
  const [row] = remote
    ? await db.select().from(workers).where(eq(workers.clearml_id, remote)).limit(1)
    : [];
  const fallback = remote && !row
    ? await db.select().from(workers).where(eq(workers.name, remote)).limit(1)
    : [];
  const worker = row ?? fallback[0];
  const policy = (worker?.policy ?? {}) as {
    accelerators?: Array<{ uuid?: string; model?: string; vram_mb?: number }>;
    capacity?: { accelerators?: Array<{ uuid?: string; model?: string; vram_mb?: number }> };
  };
  const accelerators = policy.accelerators ?? policy.capacity?.accelerators ?? [];
  return {
    clearml_worker: remote || null,
    worker_name: worker?.name ?? null,
    queue: task.queue ?? null,
    gpu_names: accelerators.map((a) => a.model ?? '').filter(Boolean),
    gpu_memory_mb: accelerators.map((a) => a.vram_mb ?? 0).filter((n) => n > 0),
    gpu_uuids: accelerators.map((a) => a.uuid ?? '').filter((u) => UUID_RE.test(u)),
    source: accelerators.length ? 'ventero-inventory' : remote ? 'clearml-worker' : 'none',
  };
}
