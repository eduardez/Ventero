/**
 * File: tests/runs-format.test.ts
 * Purpose: Pure formatter proof: PR comments never contain Discord IDs or raw
 *          untrusted mentions; metrics never invented; missing metrics report
 *          validation pending; deltas only when comparable baseline exists.
 * Backlinks: src/lib/server/runs/format.ts
 * Last: 2027-01-01
 */

import { describe, expect, it } from 'vitest';
import { renderPrComment, renderParentSummary, summarizeMetrics, escapePublic } from '$lib/server/runs/format';
import type { RunRowLike } from '$lib/server/runs/types';

const run = {
  id: '11111111-1111-4111-8111-111111111111',
  display_id: 'V-1042',
  project: 'maritornes',
  guild_id: '223456789012345678',
  channel_id: '523456789012345678',
  requester_id: '910000000000000001',
  interaction_id: 'i1',
  job_id: null,
  execution_mode: 'simulation',
  admission_state: 'ADMITTED',
  execution_state: 'COMPLETED',
  notification_state: 'pending',
  dispatch_state: 'enqueued',
  reason: null,
  repository_id: '101',
  repo: 'example/venture-test',
  pr_number: 12,
  head_sha: 'a'.repeat(40),
  base_sha: 'b'.repeat(40),
  pr_url: 'https://github.com/example/venture-test/pull/12',
  profile_name: 'smoke',
  profile_version: '1.0.0',
  profile_digest: 'digest',
  artifact_id: null,
  prior_run_id: null,
  active_key: null,
  parent_message_id: null,
  thread_id: '777777777777777777',
  thread_name: 'PR #12 · aaaaaaa · V-1042',
  pr_comment_id: null,
  task_id: 'sim-1',
  attempt_marker: null,
  cancel_requested_at: null,
  cancel_requested_by: null,
  result: {},
  created_at: new Date('2027-01-01T00:00:00Z'),
  updated_at: new Date('2027-01-01T00:01:00Z'),
  terminal_at: new Date('2027-01-01T00:01:00Z'),
  reconcile_owner: null,
  reconcile_lease_until: null,
} as RunRowLike;

describe('run formatting', () => {
  it('renders a public-safe PR comment with marker and no Discord identifiers', () => {
    const text = renderPrComment(
      {
        run,
        state: 'COMPLETED',
        latestIssue: 'loss 1.2 @everyone <@123>',
        events: [{ kind: 'run.queued', created_at: new Date('2027-01-01T00:00:10Z') }],
        metrics: summarizeMetrics({ loss: 1.2 }, 'loss', { loss: 1.5 }, true),
      },
      true,
    );
    expect(text).toContain('run:11111111-1111-4111-8111-111111111111');
    expect(text).toContain('Delta -0.3');
    expect(text).toContain('Discord thread');
    expect(text).not.toContain('910000000000000001');
    expect(text).not.toContain('523456789012345678');
    expect(text).not.toContain('<@123>');
    expect(text).toContain('@\u200beveryone');
  });
  it('hides thread link unless sharing is approved', () => {
    const text = renderPrComment({ run, state: 'QUEUED', latestIssue: null, events: [] }, false);
    expect(text).not.toContain('discord.com/channels');
  });
  it('never invents a metric and reports validation pending', () => {
    expect(summarizeMetrics({ other: 1 }, 'loss', undefined, false)).toMatchObject({ primary: null, pending: true });
    const text = renderPrComment(
      { run, state: 'COMPLETED', latestIssue: null, events: [], metrics: summarizeMetrics({}, 'loss', undefined, false) },
      false,
    );
    expect(text).toContain('Validation pending');
    expect(text).not.toMatch(/loss \d/);
  });
  it('computes deltas only for comparable baselines', () => {
    expect(summarizeMetrics({ loss: 1.1 }, 'loss', { loss: 1.5 }, true).primary?.delta).toBe(-0.4);
    expect(summarizeMetrics({ loss: 1.1 }, 'loss', { loss: 1.5 }, false).primary?.baseline).toBeUndefined();
  });
  it('renders parent summary without untrusted mentions', () => {
    const text = renderParentSummary({ run, state: 'RUNNING', latestIssue: null, events: [] }, null);
    expect(text).toContain('V-1042');
    expect(text).not.toContain('910000000000000001');
    expect(escapePublic('<@42> hi')).not.toContain('<@42>');
  });
});
