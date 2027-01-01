/**
 * File: tests/clearml-cancel-mapping.test.ts
 * Purpose: Cancellation-aware ClearML status mapping: stopped is CANCELLED
 *          only for a job already CANCELLING; other states keep failure mapping.
 * Backlinks: src/lib/server/clearml/tasks.ts
 * Last: 2027-01-01
 */

import { describe, expect, it } from 'vitest';
import { clearmlTransitionPath, mapClearMlTaskStatus } from '$lib/server/clearml/tasks';

describe('ClearML cancellation-aware mapping', () => {
  it('maps stopped to CANCELLED only when cancelling', () => {
    expect(mapClearMlTaskStatus('stopped')).toEqual({ target: 'FAILED', attemptState: 'FINISHED', outcome: 'FAILED' });
    expect(mapClearMlTaskStatus('stopped', { cancelling: true })).toEqual({
      target: 'CANCELLED',
      attemptState: 'FINISHED',
      outcome: 'CANCELLED',
    });
  });
  it('maps failed to FAILED even while cancelling', () => {
    expect(mapClearMlTaskStatus('failed', { cancelling: true })).toEqual({
      target: 'FAILED',
      attemptState: 'FINISHED',
      outcome: 'FAILED',
    });
  });
  it('only reaches CANCELLED from CANCELLING', () => {
    expect(clearmlTransitionPath('CANCELLING', 'CANCELLED')).toEqual(['CANCELLED']);
    expect(clearmlTransitionPath('RUNNING', 'CANCELLED')).toBeNull();
    expect(clearmlTransitionPath('QUEUED', 'CANCELLED')).toBeNull();
  });
});
