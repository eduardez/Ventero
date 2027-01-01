/**
 * File: src/lib/schemas/domain.ts
 * Purpose: Shared domain enums and Zod schemas — the single source of truth for
 *          job states, worker states, trust profiles, and capability names.
 * Backlinks: consumed by src/lib/server/**, src/routes/**, tests/**
 * Last: 2025-12-30
 */

import { z } from 'zod';

export const JOB_STATES = [
  'SUBMITTED',
  'VALIDATING',
  'PENDING_REVIEW',
  'APPROVED',
  'WAITING_FOR_RESOURCES',
  'QUEUED',
  'STARTING',
  'RUNNING',
  'CANCELLING',
  'CANCELLED',
  'COMPLETED',
  'FAILED',
  'TIMED_OUT',
  'INTERRUPTED',
  'REJECTED',
  'BLOCKED',
] as const;
export const jobStateSchema = z.enum(JOB_STATES);
export type JobState = z.infer<typeof jobStateSchema>;

export const JOB_TRANSITIONS: Record<JobState, JobState[]> = {
  SUBMITTED: ['VALIDATING', 'REJECTED', 'CANCELLED'],
  VALIDATING: ['PENDING_REVIEW', 'REJECTED', 'BLOCKED', 'CANCELLED'],
  PENDING_REVIEW: ['APPROVED', 'REJECTED', 'CANCELLED'],
  APPROVED: ['WAITING_FOR_RESOURCES', 'CANCELLED'],
  WAITING_FOR_RESOURCES: ['QUEUED', 'BLOCKED', 'CANCELLED', 'TIMED_OUT'],
  QUEUED: ['STARTING', 'WAITING_FOR_RESOURCES', 'CANCELLED', 'TIMED_OUT', 'INTERRUPTED'],
  STARTING: ['RUNNING', 'FAILED', 'CANCELLED', 'CANCELLING', 'TIMED_OUT', 'INTERRUPTED'],
  RUNNING: ['COMPLETED', 'FAILED', 'CANCELLING', 'TIMED_OUT', 'INTERRUPTED'],
  CANCELLING: ['CANCELLED', 'FAILED'],
  CANCELLED: [],
  COMPLETED: [],
  FAILED: ['QUEUED', 'REJECTED', 'WAITING_FOR_RESOURCES'],
  TIMED_OUT: ['QUEUED', 'WAITING_FOR_RESOURCES'],
  INTERRUPTED: ['QUEUED', 'WAITING_FOR_RESOURCES'],
  REJECTED: [],
  BLOCKED: ['WAITING_FOR_RESOURCES', 'REJECTED'],
};

export function canTransition(from: JobState, to: JobState): boolean {
  return JOB_TRANSITIONS[from]?.includes(to) ?? false;
}

export const WORKER_STATES = [
  'PENDING_ENROLL',
  'PENDING_APPROVAL',
  'AVAILABLE',
  'BUSY',
  'PAUSED',
  'DRAINING',
  'OFFLINE',
  'UNCERTAIN',
  'QUARANTINED',
  'UNKNOWN',
] as const;
export const workerStateSchema = z.enum(WORKER_STATES);
export type WorkerState = z.infer<typeof workerStateSchema>;

// Worker lifecycle. UNCERTAIN is never treated as free: a missed heartbeat
// moves an attempt to UNCERTAIN and reconciliation decides the outcome.
export const WORKER_TRANSITIONS: Record<WorkerState, WorkerState[]> = {
  PENDING_ENROLL: ['PENDING_APPROVAL', 'UNKNOWN'],
  PENDING_APPROVAL: ['AVAILABLE', 'QUARANTINED', 'UNKNOWN'],
  AVAILABLE: ['BUSY', 'PAUSED', 'DRAINING', 'OFFLINE', 'UNCERTAIN', 'QUARANTINED'],
  BUSY: ['AVAILABLE', 'PAUSED', 'DRAINING', 'OFFLINE', 'UNCERTAIN', 'QUARANTINED'],
  PAUSED: ['AVAILABLE', 'DRAINING', 'OFFLINE', 'QUARANTINED'],
  DRAINING: ['AVAILABLE', 'OFFLINE', 'QUARANTINED'],
  OFFLINE: ['AVAILABLE', 'PENDING_APPROVAL', 'UNCERTAIN', 'QUARANTINED'],
  UNCERTAIN: ['AVAILABLE', 'OFFLINE', 'QUARANTINED'],
  QUARANTINED: ['PENDING_APPROVAL', 'OFFLINE'],
  UNKNOWN: ['PENDING_ENROLL', 'PENDING_APPROVAL', 'OFFLINE', 'QUARANTINED'],
};

export function canTransitionWorker(from: WorkerState, to: WorkerState): boolean {
  return WORKER_TRANSITIONS[from]?.includes(to) ?? false;
}

export const TRUST_PROFILES = [
  'TRUSTED_SMOKE',
  'REVIEWED_RESEARCH',
  'DEDICATED_SECURE',
  'QUARANTINED',
] as const;
export const trustProfileSchema = z.enum(TRUST_PROFILES);
export type TrustProfile = z.infer<typeof trustProfileSchema>;

/** Placement matrix: job trust -> allowed worker trust profiles. */
export const TRUST_PLACEMENT: Record<TrustProfile, TrustProfile[]> = {
  TRUSTED_SMOKE: ['TRUSTED_SMOKE'],
  REVIEWED_RESEARCH: ['DEDICATED_SECURE'],
  DEDICATED_SECURE: ['DEDICATED_SECURE'],
  QUARANTINED: [],
};

export function canPlace(profile: TrustProfile, workerTrust: TrustProfile): boolean {
  return TRUST_PLACEMENT[profile]?.includes(workerTrust) ?? false;
}

export const CAPABILITIES = [
  'jobs:create',
  'jobs:launch:admin',
  'jobs:read:own',
  'jobs:read:any',
  'jobs:cancel:own',
  'jobs:cancel:any',
  'jobs:retry:any',
  'jobs:approve',
  'workers:read',
  'workers:manage',
  'queue:read',
  'config:read',
  'config:write',
  'users:read',
  'users:manage',
  'audit:read',
  'playground:execute',
] as const;
export const capabilitySchema = z.enum(CAPABILITIES);
export type Capability = z.infer<typeof capabilitySchema>;

export const ROLES = ['admin', 'reviewer', 'researcher', 'outsider'] as const;
export const roleSchema = z.enum(ROLES);
export type Role = z.infer<typeof roleSchema>;

/**
 * Web/API capability matrix (fail-closed). Discord research submissions go
 * through their own service boundary; researchers and reviewers cannot create,
 * approve, dispatch, retry or clone jobs from the dashboard or API.
 */
export const ROLE_CAPABILITIES: Record<Role, Capability[]> = {
  admin: [...CAPABILITIES],
  reviewer: [
    'jobs:read:any',
    'workers:read',
    'queue:read',
    'audit:read',
  ],
  researcher: ['jobs:read:own'],
  outsider: [],
};
