/**
 * File: tests/scheduler.test.ts
 * Purpose: Regression checks for deterministic worker selection (BF16, trust,
 *          VRAM, reservations, anti-monopoly, dataset cache, age) and capability
 *          normalization.
 * Backlinks: src/lib/server/scheduler/policy.ts, src/lib/server/workers/capabilities.ts
 * Last: 2025-12-30
 */

import { describe, expect, it } from 'vitest';
import { selectWorker, type SchedulingRequest } from '$lib/server/scheduler/policy';
import { normalizeWorker } from '$lib/server/workers/capabilities';
import { filterWorkers } from '$lib/server/workers/inventory';
import { clearmlTransitionPath, mapClearMlTaskStatus } from '$lib/server/clearml/tasks';

function make(patch: Record<string, unknown>) {
  return normalizeWorker({
    worker_id: 'w',
    name: 'w',
    gpu_type: 'NVIDIA GeForce RTX 3090',
    gpu_memory_gb: 24,
    state: 'AVAILABLE',
    trust_profile: 'DEDICATED_SECURE',
    capability: ['bf16'],
    created_at: '2025-01-01T00:00:00Z',
    ...patch,
  });
}

const israfel = make({
  worker_id: 'israfel', name: 'israfel', gpu_type: 'NVIDIA GeForce GTX 1050',
  gpu_memory_gb: 4, capability: [], israfel: true, is_trusted_smoke: true,
  trust_profile: 'TRUSTED_SMOKE', created_at: '2025-01-01T00:00:00Z',
});
const w3090 = make({ worker_id: '3090', name: 'shared-3090' });
const w3060 = make({
  worker_id: '3060', name: 'shared-3060', gpu_type: 'NVIDIA GeForce RTX 3060',
  gpu_memory_gb: 12, created_at: '2025-02-01T00:00:00Z',
});
const offline4090 = make({
  worker_id: '4090', name: 'offline-4090', gpu_type: 'NVIDIA GeForce RTX 4090',
  state: 'OFFLINE',
});

const request = (patch: Partial<SchedulingRequest> = {}): SchedulingRequest => ({
  job_id: 'j1', owner_discord_id: 'u1', needs_bf16: false,
  vram_gb_required: 4, trust_profile: 'TRUSTED_SMOKE', ...patch,
});

describe('selectWorker', () => {
  it('smoke prefers israfel and never sends BF16 there', () => {
    expect(selectWorker(request(), [w3090, israfel]).worker?.name).toBe('israfel');
    const bf16 = selectWorker(
      request({ needs_bf16: true, trust_profile: 'REVIEWED_RESEARCH' }),
      [israfel, w3090],
    );
    expect(bf16.worker?.name).toBe('shared-3090');
  });

  it('picks smallest sufficient VRAM, then dataset cache, then age', () => {
    const pick = selectWorker(
      request({ needs_bf16: true, vram_gb_required: 10, trust_profile: 'REVIEWED_RESEARCH' }),
      [w3090, w3060],
    );
    expect(pick.worker?.name).toBe('shared-3060');
    const cached = selectWorker(
      request({
        needs_bf16: true, vram_gb_required: 10, trust_profile: 'REVIEWED_RESEARCH',
        dataset: 'minigolfo-es-v1',
      }),
      [w3090, w3060],
      { dataset_cache: { '3060': 'minigolfo-es-v1' } },
    );
    expect(cached.worker?.name).toBe('shared-3060');
  });

  it('rejects with exact reasons', () => {
    expect(
      selectWorker(
        request({ needs_bf16: true, vram_gb_required: 10, trust_profile: 'REVIEWED_RESEARCH' }),
        [offline4090],
      ).reason,
    ).toBe('worker-offline');
    const reserved = selectWorker(request(), [israfel], {
      reserved_worker_ids: ['israfel'],
    });
    expect(reserved.worker).toBeNull();
    expect(reserved.reason).toBe('reservation-conflict');
    const busy = make({ worker_id: 'b', name: 'busy', state: 'BUSY' });
    expect(
      selectWorker(
        request({ needs_bf16: true, vram_gb_required: 10, trust_profile: 'REVIEWED_RESEARCH' }),
        [busy],
      ).reason,
    ).toBe('worker-busy');
    expect(
      selectWorker(
        request({ needs_bf16: true, vram_gb_required: 10, trust_profile: 'REVIEWED_RESEARCH' }),
        [w3090],
        { owner_active_workers: { '3090': 'u1' } },
      ).reason,
    ).toBe('anti-monopoly');
    expect(
      selectWorker(request(), [israfel], {
        quota: { active_jobs: 1, max_active_jobs: 1 },
      }).reason,
    ).toBe('quota-exceeded');
    expect(
      selectWorker(request(), [israfel], { quota: { active_jobs: 0, max_active_jobs: 1 } }).worker?.name,
    ).toBe('israfel');
  });

  it('high-trust jobs require selinux_enforcing', () => {
    const insecure = make({
      worker_id: 'i', name: 'insecure', capability: ['bf16', 'selinux-permissive'],
    });
    expect(
      selectWorker(
        request({ needs_bf16: true, vram_gb_required: 10, trust_profile: 'REVIEWED_RESEARCH' }),
        [insecure],
      ).worker,
    ).toBeNull();
  });
});

describe('worker normalization + filters', () => {
  it('maps ClearML task statuses to safe local transitions', () => {
    expect(mapClearMlTaskStatus('in_progress')).toEqual({ target: 'RUNNING', attemptState: 'RUNNING' });
    expect(mapClearMlTaskStatus('completed')).toEqual({ target: 'COMPLETED', attemptState: 'FINISHED', outcome: 'FINISHED' });
    expect(mapClearMlTaskStatus('failed')).toEqual({ target: 'FAILED', attemptState: 'FINISHED', outcome: 'FAILED' });
    expect(mapClearMlTaskStatus('stopped')).toMatchObject({ target: 'FAILED' });
    expect(mapClearMlTaskStatus('queued')).toEqual({ target: null });
    expect(mapClearMlTaskStatus('unknown')).toEqual({ target: null });
  });
  it('plans legal local transition paths from ClearML states', () => {
    expect(clearmlTransitionPath('QUEUED', 'RUNNING')).toEqual(['STARTING', 'RUNNING']);
    expect(clearmlTransitionPath('RUNNING', 'COMPLETED')).toEqual(['COMPLETED']);
    expect(clearmlTransitionPath('QUEUED', 'FAILED')).toEqual(['STARTING', 'FAILED']);
    expect(clearmlTransitionPath('CANCELLING', 'COMPLETED')).toBeNull();
  });

  it('derives BF16, trust, queue, security checks', () => {
    const w = normalizeWorker({
      discord_role_id: 'role-1',
      gpu_type: 'NVIDIA GeForce GTX 1050',
      gpu_memory_gb: 4,
      israfel: true,
      state: 'AVAILABLE',
    });
    expect(w.worker_id).toBe('role-1');
    expect(w.supports_bf16).toBe(false);
    expect(w.trust_profile).toBe('TRUSTED_SMOKE');
    expect(w.queue).toBe('gpu-israfel');
    const bf16 = normalizeWorker({ gpu_type: 'NVIDIA A100 80GB', state: 'AVAILABLE' });
    expect(bf16.supports_bf16).toBe(true);
    expect(bf16.trust_profile).toBe('REVIEWED_RESEARCH');
  });

  it('filters by trust, capability, and schedulable', () => {
    const list = [israfel, w3090, offline4090];
    expect(filterWorkers(list, { trust_profile: 'TRUSTED_SMOKE' })).toHaveLength(1);
    // Sorted by worker_id: '3090' < '4090'.
    expect(filterWorkers(list, { capability: 'bf16' }).map((w) => w.name)).toEqual([
      'shared-3090',
      'offline-4090',
    ]);
    expect(filterWorkers(list, { schedulable: true }).map((w) => w.name)).toEqual([
      'shared-3090',
      'israfel',
    ]);
  });
});
