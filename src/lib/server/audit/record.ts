/**
 * File: src/lib/server/audit/record.ts
 * Purpose: Append-only audit helper — writes audit_events with optional
 *          severity/correlation/worker fields embedded in detail (no schema churn).
 * Backlinks: src/routes/api/v1/**, src/lib/server/jobs/service.ts
 * Last: 2025-12-30
 */

import { db } from '$lib/server/db';
import { auditEvents } from '$lib/db/schema';

export interface AuditInput {
  event_type: string;
  detail?: Record<string, unknown>;
  user_id?: string | null;
  job_id?: string | null;
  job_attempt_id?: string | null;
  severity?: 'INFO' | 'WARNING' | 'ERROR' | 'CRITICAL';
  correlation_id?: string;
  worker_id?: string | null;
}

export async function recordAudit(input: AuditInput): Promise<void> {
  const detail: Record<string, unknown> = {
    ...(input.detail ?? {}),
    ...(input.severity ? { severity: input.severity } : {}),
    ...(input.correlation_id ? { correlation_id: input.correlation_id } : {}),
    ...(input.worker_id ? { worker_id: input.worker_id } : {}),
  };
  await db.insert(auditEvents).values({
    job_id: input.job_id ?? null,
    job_attempt_id: input.job_attempt_id ?? null,
    user_id: input.user_id ?? null,
    event_type: input.event_type,
    detail,
  });
}
