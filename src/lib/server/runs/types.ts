/**
 * File: src/lib/server/runs/types.ts
 * Purpose: Shared run-domain types for the PR-run pipeline.
 * Backlinks: src/lib/server/runs/*.ts, src/lib/db/schema.ts
 * Last: 2027-01-01
 */

import type { runs, runEvents, runDeliveries, runArtifacts, runDispatchIntents } from '$lib/db/schema';

export type RunRowLike = typeof runs.$inferSelect;
export type RunEventRow = typeof runEvents.$inferSelect;
export type RunDeliveryRow = typeof runDeliveries.$inferSelect;
export type RunArtifactRow = typeof runArtifacts.$inferSelect;
export type RunDispatchIntentRow = typeof runDispatchIntents.$inferSelect;

export type AdmissionState = 'ADMITTED' | 'BLOCKED' | 'WAITING_REVIEW';
export type ExecutionState = 'PENDING' | 'WAITING' | 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'TIMED_OUT';
export type DeliveryDestination = 'discord.parent' | 'discord.thread' | 'github.comment';
export type DeliveryKind = 'summary' | 'milestone' | 'terminal' | 'log';
