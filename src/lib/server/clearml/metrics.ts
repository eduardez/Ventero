/**
 * File: src/lib/server/clearml/metrics.ts
 * Purpose: ClearML task metrics — scalar series and single-value scalars from the
 *          events/logger endpoints (typed, Zod-validated).
 * Backlinks: consumed by src/routes/api/v1/jobs/[id]/metrics, dashboard charts
 * Last: 2025-12-30
 */

import { z } from 'zod';
import { ClearMLClient, getClearMLClient, unwrap } from './client';

/** ClearML scalar metric series: metric name -> variants -> [[value, timestamp], ...]. */
export const metricSeriesSchema = z.record(
  z.string(),
  z.record(
    z.string(),
    z.array(z.tuple([z.union([z.number(), z.string()]), z.number()]))
  )
);
export type MetricSeries = z.infer<typeof metricSeriesSchema>;

/** Scalar map: metric name -> value. */
export const scalarMetricsSchema = z.record(z.string(), z.union([z.number(), z.string()]));
export type ScalarMetrics = z.infer<typeof scalarMetricsSchema>;

// Last-value endpoints return metric -> scalar, or metric -> variant -> scalar.
const scalarMetricsResponseSchema = unwrap(
  z.object({ metrics: z.record(z.string(), z.unknown()) }).loose()
);

const seriesResponseSchema = unwrap(z.object({ metrics: metricSeriesSchema }).loose());

export interface MetricsQuery {
  /** Metric names; omit for all. */
  metrics?: string[];
  /** Variant names (e.g. plot titles); omit for last. */
  variants?: string[];
  /** Maximum samples per series. */
  samples?: number;
}

/**
 * Fetch scalar series values for a task.
 * Endpoint: `events.get_task_scalar_metrics` (same data the SDK exposes as
 * `task.get_reported_scalars`).
 */
export async function getTaskScalarMetrics(
  taskId: string,
  query: MetricsQuery = {},
  client: ClearMLClient = getClearMLClient()
): Promise<MetricSeries> {
  const result = await client.request(
    'events.get_task_scalar_metrics',
    {
      task: taskId,
      ...(query.metrics ? { metrics: query.metrics } : {}),
      ...(query.variants ? { variants: query.variants } : {}),
      ...(query.samples !== undefined ? { samples: query.samples } : {}),
    },
    seriesResponseSchema
  );
  return result.metrics;
}

/**
 * Fetch the latest scalar values for a task.
 * Endpoint: `events.get_task_single_values_scalar_metrics` (SDK `task.get_last_scalar_metrics`).
 */
export async function getTaskScalarMetricsLastValues(
  taskId: string,
  query: MetricsQuery = {},
  client: ClearMLClient = getClearMLClient()
): Promise<ScalarMetrics> {
  const result = await client.request(
    'events.get_task_single_values_scalar_metrics',
    {
      task: taskId,
      ...(query.metrics ? { metrics: query.metrics } : {}),
      ...(query.variants ? { variants: query.variants } : {}),
    },
    scalarMetricsResponseSchema
  );
  const raw: Record<string, unknown> = result.metrics;
  const out: ScalarMetrics = {};
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value === 'number' || typeof value === 'string') out[name] = value;
    else if (value && typeof value === 'object') {
      const nested = Object.entries(value);
      const first = nested[0]?.[1];
      if (typeof first === 'number') out[name] = first;
      else if (Array.isArray(first) && typeof first[0] === 'number') out[name] = first[0];
      else if (first && typeof first === 'object') {
        const inner = Object.values(first)[0];
        if (Array.isArray(inner) && typeof inner[0] === 'number') out[name] = inner[0];
      }
    }
  }
  return out;
}

export interface MetricChartPoint {
  name: string;
  series: string;
  value: number;
  timestamp: number;
}

/** Flatten nested series into chart-ready points sorted by timestamp. */
export function flattenMetricSeries(series: MetricSeries): MetricChartPoint[] {
  const points: MetricChartPoint[] = [];
  for (const [name, variants] of Object.entries(series)) {
    for (const [variant, samples] of Object.entries(variants)) {
      for (const [value, timestamp] of samples) {
        points.push({ name, series: variant, value: Number(value), timestamp });
      }
    }
  }
  return points.sort((a, b) => a.timestamp - b.timestamp);
}
