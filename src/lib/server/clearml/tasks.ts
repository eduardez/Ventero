/**
 * File: src/lib/server/clearml/tasks.ts
 * Purpose: ClearML task lifecycle — create, clone from controlled template, enqueue,
 *          stop, status, and read logs (all calls correlate via the shared client).
 * Backlinks: consumed by src/lib/server/jobs/**, src/routes/api/v1/jobs/**
 * Last: 2025-12-30
 */

import { z } from 'zod';
import { ClearMLError, ClearMLClient, getClearMLClient, unwrap } from './client';
import { getOrCreateProject } from './projects';
import type { JobState } from '$lib/schemas/domain';

export const CLEARML_TASK_STATUSES = [
  'created',
  'queued',
  'in_progress',
  'stopped',
  'published',
  'failed',
  'completed',
  'unknown',
] as const;

/** Map a ClearML task status to the local job state we can safely apply. */
export function mapClearMlTaskStatus(
  status: string,
  context: { cancelling?: boolean } = {}
): {
  target: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | null;
  attemptState?: 'RUNNING' | 'FINISHED';
  outcome?: 'FINISHED' | 'FAILED' | 'CANCELLED';
} {
  const normalized = status.trim().toLowerCase();
  if (normalized === 'in_progress' || normalized === 'running') {
    return { target: 'RUNNING', attemptState: 'RUNNING' };
  }
  if (normalized === 'completed' || normalized === 'published') {
    return { target: 'COMPLETED', attemptState: 'FINISHED', outcome: 'FINISHED' };
  }
  if (normalized === 'stopped') {
    // A user-requested stop is not an execution failure.
    if (context.cancelling) {
      return { target: 'CANCELLED', attemptState: 'FINISHED', outcome: 'CANCELLED' };
    }
    return { target: 'FAILED', attemptState: 'FINISHED', outcome: 'FAILED' };
  }
  if (normalized === 'failed') {
    return { target: 'FAILED', attemptState: 'FINISHED', outcome: 'FAILED' };
  }
  // created/queued/unknown do not justify a job transition.
  return { target: null };
}

/**
 * Plan the local state-machine steps from `from` to a ClearML target state.
 * Returns null when the target cannot be legally reached from the current job
 * state (for example, an in-progress task on a job already cancelling).
 */
export function clearmlTransitionPath(
  from: JobState,
  target: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED'
): JobState[] | null {
  if (target === 'CANCELLED') {
    if (from === 'CANCELLING') return ['CANCELLED'];
    return null;
  }
  if (target === 'RUNNING') {
    if (from === 'QUEUED') return ['STARTING', 'RUNNING'];
    if (from === 'STARTING') return ['RUNNING'];
    if (from === 'RUNNING') return [];
    return null;
  }
  if (target === 'COMPLETED') {
    if (from === 'QUEUED') return ['STARTING', 'RUNNING', 'COMPLETED'];
    if (from === 'STARTING') return ['RUNNING', 'COMPLETED'];
    if (from === 'RUNNING') return ['COMPLETED'];
    return null;
  }
  if (from === 'QUEUED') return ['STARTING', 'FAILED'];
  if (from === 'STARTING' || from === 'RUNNING' || from === 'CANCELLING') return ['FAILED'];
  return null;
}

export const clearmlTaskSchema = z.object({
  id: z.string(),
  name: z.string().default(''),
  project: z.string().nullable().optional(),
  status: z.string().default('unknown'),
  tags: z.array(z.string()).optional(),
  user: z.string().nullable().optional(),
  created: z.string().nullable().optional(),
  started: z.string().nullable().optional(),
  completed: z.string().nullable().optional(),
  last_update: z.string().nullable().optional(),
  status_reason: z.string().nullable().optional(),
  status_message: z.string().nullable().optional(),
  worker: z.string().nullable().optional(),
  queue: z.string().nullable().optional(),
  container: z.record(z.string(), z.unknown()).nullable().optional(),
  script: z.record(z.string(), z.unknown()).nullable().optional(),
  hyperparams: z.record(z.string(), z.unknown()).nullable().optional(),
}).loose();
export type ClearMLTask = z.infer<typeof clearmlTaskSchema>;

const taskResponseSchema = unwrap(z.object({ task: clearmlTaskSchema }).loose());
const taskListResponseSchema = unwrap(z.object({ tasks: z.array(clearmlTaskSchema) }).loose());
const idResponseSchema = unwrap(z.object({ id: z.string().min(1) }).loose());
const enqueueResponseSchema = unwrap(
  z.object({
    queued: z.number().int().nullable().optional(),
    updated: z.number().int().nullable().optional(),
  }).loose()
);
const looseTaskMutationSchema = unwrap(
  z.union([z.object({ task: clearmlTaskSchema }).loose(), clearmlTaskSchema, z.record(z.string(), z.unknown())])
);

export type TaskContainer = Record<string, unknown> & { image?: string };
export type TaskScript = Record<string, unknown> & { entry_point?: string };

export interface CreateTaskParams {
  name: string;
  project?: string;
  task_type?: string;
  comment?: string;
  tags?: string[];
  container?: TaskContainer;
  script?: TaskScript;
}

/**
 * Create a ClearML task with an explicit project ID and executable container/script.
 * `projects.create` takes `name`; `tasks.create` takes the resolved project ID.
 */
export async function createTask(
  params: CreateTaskParams,
  client: ClearMLClient = getClearMLClient()
): Promise<ClearMLTask> {
  const projectName = params.project?.trim() || process.env.CLEARML_PROJECT || 'cervantes-compute';
  if (!projectName) throw new ClearMLError('ClearML project name is required', 400, 'projects.create');
  const project = await getOrCreateProject(projectName, client);
  if (!project?.id) throw new ClearMLError(`ClearML project not found: ${projectName}`, 404, 'projects.get_all');
  const created = await client.request(
    'tasks.create',
    {
      name: params.name,
      project: project.id,
      type: params.task_type ?? 'training',
      comment: params.comment,
      tags: params.tags,
      container: params.container,
      script: params.script,
    },
    idResponseSchema
  );
  if (!created.id.trim()) throw new ClearMLError('ClearML tasks.create returned empty task id', 502, 'tasks.create');
  // `tasks.create` returns { id } (not the full object); fetch the record after.
  // Preserve the created id on failure so dispatch marks the intent AMBIGUOUS.
  let task: ClearMLTask | null;
  try {
    task = await getTask(created.id, client);
  } catch (e) {
    const status = e instanceof ClearMLError ? e.status : null;
    const body = e instanceof ClearMLError ? e.body : null;
    const message = e instanceof Error ? e.message : String(e);
    throw new ClearMLError(message, status, 'tasks.get_by_id', body, created.id);
  }
  if (!task) {
    throw new ClearMLError(`ClearML task ${created.id} disappeared after create`, 502, 'tasks.create', null, created.id);
  }
  return task;
}

export interface CloneTaskParams {
  /** Source template task id. */
  task: string;
  name: string;
  project?: string;
  tags?: string[];
  comment?: string;
}

export async function cloneTask(
  params: CloneTaskParams,
  client: ClearMLClient = getClearMLClient()
): Promise<ClearMLTask> {
  const cloned = await client.request(
    'tasks.clone',
    {
      task: params.task,
      new_task_name: params.name,
      new_task_project: params.project,
      new_task_tags: params.tags,
      new_task_comment: params.comment,
      // callers own template sanitization; keep depth explicit for recipe cloning
      clone_task: true,
    },
    idResponseSchema
  );
  const task = await getTask(cloned.id, client);
  if (!task) throw new ClearMLError(`ClearML task ${cloned.id} disappeared after clone`, 502, 'tasks.create');
  return task;
}

export async function getTask(
  taskId: string,
  client: ClearMLClient = getClearMLClient()
): Promise<ClearMLTask | null> {
  try {
    const result = await client.request('tasks.get_by_id', { task: taskId }, taskResponseSchema);
    return result.task;
  } catch (err) {
    if (err && typeof err === 'object' && 'status' in err && err.status === 404) return null;
    throw err;
  }
}

export interface ListTasksParams {
  project?: string;
  name?: string;
  tags?: string[];
  status?: string;
  limit?: number;
  page?: number;
}

export async function listTasks(
  params: ListTasksParams = {},
  client: ClearMLClient = getClearMLClient()
): Promise<ClearMLTask[]> {
  const result = await client.request(
    'tasks.get_all',
    {
      ...(params.project ? { project_name: params.project } : {}),
      name: params.name,
      tags: params.tags,
      status: params.status,
      page: params.page ?? 0,
      page_size: params.limit ?? 100,
    },
    taskListResponseSchema
  );
  return result.tasks;
}

export async function enqueueTask(
  taskId: string,
  queueId: string,
  client: ClearMLClient = getClearMLClient()
): Promise<void> {
  const result = await client.request(
    'tasks.enqueue',
    { task: taskId, queue: queueId },
    enqueueResponseSchema
  );
  if (result.queued !== 1) {
    throw new ClearMLError('ClearML tasks.enqueue did not acknowledge task', 502, 'tasks.enqueue', result);
  }
}

export async function dequeueTask(
  taskId: string,
  client: ClearMLClient = getClearMLClient()
): Promise<void> {
  await client.request('tasks.dequeue', { task: taskId, queue: null }, looseTaskMutationSchema);
}

export async function stopTask(
  taskId: string,
  client: ClearMLClient = getClearMLClient()
): Promise<void> {
  await client.request('tasks.stop', { task: taskId }, looseTaskMutationSchema);
}

export interface GetLogsOptions {
  /** Only return lines after this timestamp (ISO string as accepted by ClearML). */
  from?: string;
  /** Maximum log lines; ClearML may return fewer. */
  lines?: number;
}

export async function getTaskLogs(
  taskId: string,
  options: GetLogsOptions = {},
  client: ClearMLClient = getClearMLClient()
): Promise<string> {
  // tasks.get_reported_console_output returns a plain-text console blob.
  const text = await client.requestText('tasks.get_reported_console_output', {
    task: taskId,
    ...(options.from ? { from_date: options.from } : {}),
    ...(options.lines !== undefined ? { lines: options.lines } : {}),
  });
  // Tolerate deployments that wrap the blob in JSON.
  if (text.trimStart().startsWith('{')) {
    try {
      const parsed = z
        .union([
          z.string(),
          z.object({ console: z.string() }).loose(),
          z.object({ data: z.string() }).loose(),
        ])
        .safeParse(JSON.parse(text));
      if (parsed.success) {
        const value: unknown = parsed.data;
        if (typeof value === 'string') return value;
        if (value && typeof value === 'object') {
          const obj = value as Record<string, unknown>;
          if (typeof obj.console === 'string') return obj.console;
          if (typeof obj.data === 'string') return obj.data;
        }
      }
    } catch {
      // not JSON — return raw text
    }
  }
  return text;
}

export const taskSummarySchema = z.object({
  id: z.string(),
  name: z.string().default(''),
  status: z.string().default('unknown'),
  project: z.string().nullable().optional(),
  worker: z.string().nullable().optional(),
  queue: z.string().nullable().optional(),
  status_reason: z.string().nullable().optional(),
  status_message: z.string().nullable().optional(),
  started: z.string().nullable().optional(),
  completed: z.string().nullable().optional(),
}).loose();
export type TaskSummary = z.infer<typeof taskSummarySchema>;

export function summarizeTask(task: ClearMLTask): TaskSummary {
  return taskSummarySchema.parse({
    id: task.id,
    name: task.name,
    status: task.status,
    project: task.project,
    worker: task.worker,
    queue: task.queue,
    status_reason: task.status_reason,
    status_message: task.status_message,
    started: task.started,
    completed: task.completed,
  });
}

const queueTaskListSchema = unwrap(z.object({ tasks: z.array(clearmlTaskSchema) }).loose());

export async function listQueueTasks(
  queueId: string,
  limit = 100,
  client: ClearMLClient = getClearMLClient()
): Promise<ClearMLTask[]> {
  const result = await client.request(
    'queues.get_queue_tasks',
    { queue: queueId, page: 0, page_size: limit },
    queueTaskListSchema
  );
  return result.tasks;
}
