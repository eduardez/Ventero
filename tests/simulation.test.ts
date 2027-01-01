import { describe, expect, it } from 'vitest';
import {
  assertSimulationAllowed,
  simulationMetricsForManifest,
  simulationModeEnabled,
  simulationOutcomeForManifest,
} from '../src/lib/server/simulation-policy';
import { canonicalJson } from '../src/lib/server/jobs/admission';

describe('simulation backend policy', () => {
  it('is opt-in and disabled by default', () => {
    expect(simulationModeEnabled({})).toBe(false);
    expect(assertSimulationAllowed({})).toBe(false);
  });
  it('accepts explicit true values in development', () => {
    for (const value of ['true', 'TRUE', '1', 'yes', 'on']) {
      expect(simulationModeEnabled({ SIMULATION_MODE: value })).toBe(true);
      expect(assertSimulationAllowed({ SIMULATION_MODE: value, APP_ENV: 'development' })).toBe(true);
    }
  });
  it('refuses simulation in production', () => {
    expect(() => assertSimulationAllowed({ SIMULATION_MODE: 'true', APP_ENV: 'production' })).toThrow(
      /forbidden when APP_ENV=production/
    );
  });
  it('refuses simulation under NODE_ENV=production without APP_ENV', () => {
    expect(() => assertSimulationAllowed({ SIMULATION_MODE: 'true', NODE_ENV: 'production' })).toThrow(
      /forbidden when NODE_ENV=production/
    );
    expect(assertSimulationAllowed({ SIMULATION_MODE: 'true', NODE_ENV: 'production', APP_ENV: 'development' })).toBe(true);
  });
  it('drives deterministic outcomes from manifest params', () => {
    expect(simulationOutcomeForManifest({ kind: 'smoke', params: {} })).toBe('COMPLETED');
    expect(simulationOutcomeForManifest({ kind: 'smoke', params: { simulate_fail: true } })).toBe('FAILED');
    expect(simulationOutcomeForManifest({ kind: 'smoke', params: { simulate_timeout: 'true' } })).toBe('TIMED_OUT');
  });
  it('produces bounded deterministic metrics', () => {
    const metrics = simulationMetricsForManifest({ kind: 'training', params: { epochs: 3 } });
    expect(metrics.filter((m) => m.metric === 'loss')).toHaveLength(3);
    expect(metrics[0]).toEqual({ metric: 'loss', split: 'train', step: 1, value: 2.52 });
    expect(simulationMetricsForManifest({ kind: 'smoke', params: {} })).toEqual([
      { metric: 'smoke_ok', split: null, step: 1, value: 1 },
      { metric: 'duration_s', split: null, step: 1, value: 1.25 },
    ]);
    expect(simulationMetricsForManifest({ kind: 'smoke', params: { simulate_timeout: true } })).toEqual([
      { metric: 'timeout', split: null, step: 0, value: 1 },
    ]);
  });
  it('canonical JSON is stable for idempotency hashing', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, 1] } })).toBe('{"a":{"c":[3,1],"d":2},"b":1}');
  });
});
