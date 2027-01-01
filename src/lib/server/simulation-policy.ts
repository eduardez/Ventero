/**
 * File: src/lib/server/simulation-policy.ts
 * Purpose: Pure guards/helpers for the explicit development simulation backend.
 *          Simulation is opt-in (SIMULATION_MODE=true), forbidden when
 *          APP_ENV=production, and never silently replaces ClearML in production.
 * Backlinks: src/lib/server/simulation.ts, src/lib/server/jobs/service.ts, tests/simulation.test.ts
 */

export const SIMULATION_STEP_DEFAULT_MS = 500;

export type SimulationOutcome = 'COMPLETED' | 'FAILED' | 'TIMED_OUT';

export function simulationModeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (env.SIMULATION_MODE ?? '').trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}

/** Throws when simulation is enabled in a production environment. */
export function assertSimulationAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!simulationModeEnabled(env)) return false;
  const appEnv = (env.APP_ENV ?? '').trim().toLowerCase();
  const nodeEnv = (env.NODE_ENV ?? '').trim().toLowerCase();
  // Compose sets NODE_ENV=production with APP_ENV=development, so APP_ENV wins
  // when present; a raw production image without APP_ENV still refuses simulation.
  const isProduction = appEnv ? appEnv === 'production' : nodeEnv === 'production';
  if (isProduction) {
    throw new Error(
      appEnv === 'production'
        ? 'SIMULATION_MODE is forbidden when APP_ENV=production'
        : 'SIMULATION_MODE is forbidden when NODE_ENV=production'
    );
  }
  return true;
}

export function simulationStepMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number.parseInt(env.SIMULATION_STEP_MS ?? '', 10);
  if (!Number.isFinite(raw)) return SIMULATION_STEP_DEFAULT_MS;
  return Math.min(60_000, Math.max(0, raw));
}

/** Deterministic simulated result driven by scalar manifest params. */
export function simulationOutcomeForManifest(manifest: {
  kind?: string;
  params?: Record<string, unknown>;
}): SimulationOutcome {
  const params = manifest.params ?? {};
  const truthy = (v: unknown) => v === true || v === 'true' || v === 1 || v === '1';
  if (truthy(params.simulate_timeout)) return 'TIMED_OUT';
  if (truthy(params.simulate_fail)) return 'FAILED';
  return 'COMPLETED';
}

export interface SimulationMetricPoint {
  metric: string;
  split: string | null;
  step: number | null;
  value: number;
}

/** Deterministic metric series for smoke and training manifests. */
export function simulationMetricsForManifest(manifest: {
  kind?: string;
  params?: Record<string, unknown>;
}): SimulationMetricPoint[] {
  const params = manifest.params ?? {};
  const epochsRaw = Number(params.epochs ?? 3);
  const epochs = Number.isFinite(epochsRaw) ? Math.min(20, Math.max(1, Math.trunc(epochsRaw))) : 3;
  const outcome = simulationOutcomeForManifest(manifest);
  if (outcome === 'TIMED_OUT') {
    return [{ metric: 'timeout', split: null, step: 0, value: 1 }];
  }
  if (manifest.kind === 'training') {
    const points: SimulationMetricPoint[] = [];
    for (let step = 1; step <= epochs; step += 1) {
      points.push({ metric: 'loss', split: 'train', step, value: Number((2.4 / step + 0.12).toFixed(4)) });
      points.push({ metric: 'val_loss', split: 'val', step, value: Number((2.6 / step + 0.16).toFixed(4)) });
      points.push({ metric: 'accuracy', split: 'val', step, value: Number(Math.min(0.98, 0.62 + step * 0.08).toFixed(4)) });
    }
    if (outcome === 'FAILED') points.push({ metric: 'failed', split: null, step: epochs, value: 1 });
    return points;
  }
  return [
    { metric: 'smoke_ok', split: null, step: 1, value: outcome === 'COMPLETED' ? 1 : 0 },
    { metric: 'duration_s', split: null, step: 1, value: 1.25 },
  ];
}
