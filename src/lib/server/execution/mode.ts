/**
 * File: src/lib/server/execution/mode.ts
 * Purpose: Single source of truth for the execution backend mode
 *          (`VENTERO_EXECUTION_MODE` simulation|clearml, legacy SIMULATION_MODE
 *          fallback). Simulation is forbidden in production and can never reach
 *          ClearML adapters, even if real credentials are present in the env.
 * Backlinks: src/lib/server/simulation-policy.ts, src/lib/server/clearml/client.ts,
 *            src/lib/server/jobs/service.ts, tests/simulation.test.ts
 * Last: 2027-01-01
 */

export type ExecutionMode = 'simulation' | 'clearml';

const FALSE_VALUES = ['false', '0', 'no', 'off'];
const TRUE_VALUES = ['true', '1', 'yes', 'on'];

export function executionMode(env: NodeJS.ProcessEnv = process.env): ExecutionMode {
  const raw = (env.VENTERO_EXECUTION_MODE ?? '').trim().toLowerCase();
  const appEnv = (env.APP_ENV ?? '').trim().toLowerCase();
  const nodeEnv = (env.NODE_ENV ?? '').trim().toLowerCase();

  let mode: ExecutionMode;
  if (raw) {
    if (raw !== 'simulation' && raw !== 'clearml') {
      throw new Error(`Unknown VENTERO_EXECUTION_MODE: ${raw}`);
    }
    mode = raw;
  } else {
    const sim = (env.SIMULATION_MODE ?? '').trim().toLowerCase();
    if (sim && !TRUE_VALUES.includes(sim) && !FALSE_VALUES.includes(sim)) {
      throw new Error(`Unknown SIMULATION_MODE: ${sim}`);
    }
    mode = TRUE_VALUES.includes(sim) ? 'simulation' : 'clearml';
  }

  if (mode === 'simulation') {
    const isProduction = appEnv ? appEnv === 'production' : nodeEnv === 'production';
    if (isProduction) {
      throw new Error(
        appEnv === 'production'
          ? 'SIMULATION_MODE is forbidden when APP_ENV=production'
          : 'SIMULATION_MODE is forbidden when NODE_ENV=production',
      );
    }
  }
  return mode;
}

export function simulationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return executionMode(env) === 'simulation';
  } catch {
    return false;
  }
}
