/**
 * File: src/lib/server/clearml/ingest.ts
 * Purpose: Push Ventero telemetry (metric/artifact attempts) to ClearML through
 *          the APIClient `/api/v1/events.add_*` endpoints, reusing the existing
 *          ClearML client auth/retry. Each call carries a deterministic id so a
 *          retried outbox row does not duplicate ClearML scalar events.
 * Backlinks: src/lib/server/outbox/exporter.ts, src/lib/server/clearml/client.ts
 * Last: 2025-12-31
 */

import { z } from 'zod';
import { getClearMLClient } from './client';

const loose = z.object({}).loose();

export interface ClearMLTaskRef {
  clearml_task_id: string;
}

/** Add one scalar metric event to a task (ClearML events.add_scalar). */
export async function pushScalar(
  taskId: string,
  metric: {
    metric: string;
    stream: string;
    seq: number;
    step: number | null;
    split: string | null;
    value: number;
  },
  timestampMs: number
): Promise<void> {
  const client = getClearMLClient();
  const variant = metric.split ? `${metric.stream}/${metric.split}` : metric.stream;
  await client.request(
    'events.add_scalar',
    {
      task: taskId,
      timestamp: timestampMs,
      type: 'training',
      metric: metric.metric,
      value: metric.value,
      iteration: metric.step ?? metric.seq,
      x_axis: metric.step ?? metric.seq,
      variant,
      dedup_key: `ventero:${taskId}:${metric.stream}:${metric.seq}`,
    },
    loose
  );
}

/** Register an artifact metadata link on the task (ClearML tasks.add_artifacts). */
export async function pushArtifact(
  taskId: string,
  artifact: {
    name: string;
    kind: string;
    uri: string;
    size_bytes: number | null;
    sha256: string | null;
  }
): Promise<void> {
  const client = getClearMLClient();
  await client.request(
    'tasks.add_artifacts',
    {
      task: taskId,
      artifacts: [
        {
          name: artifact.name,
          type: artifact.kind,
          mode: artifact.uri.startsWith('data:') ? 'data' : 'url',
          content: artifact.uri,
          metadata: {
            size_bytes: artifact.size_bytes,
            sha256: artifact.sha256,
          },
        },
      ],
    },
    loose
  );
}

/** Record the attempt terminal state as a ClearML task event. */
export async function pushFinished(
  taskId: string,
  payload: { outcome: string; exit_code: number | null; job_id: string }
): Promise<void> {
  const client = getClearMLClient();
  await client.request(
    'events.add_event_reference',
    {
      task: taskId,
      timestamp: Date.now(),
      event_type: `maritornes.attempt.${payload.outcome.toLowerCase()}`,
      event_data: { exit_code: payload.exit_code, job_id: payload.job_id },
    },
    loose
  );
}
