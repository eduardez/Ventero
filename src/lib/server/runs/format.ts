/**
 * File: src/lib/server/runs/format.ts
 * Purpose: Pure, bounded renderers for Discord thread/parent messages and the
 *          public-safe GitHub PR comment. No raw logs, secrets, internal URLs,
 *          volunteer hostnames or untrusted mentions. GitHub comments never
 *          contain private Discord identifiers.
 * Backlinks: src/lib/server/runs/service.ts, src/lib/server/runs/delivery.ts,
 *            tests/runs-format.test.ts
 * Last: 2027-01-01
 */

import type { RunRowLike } from './types';

const MENTION_RE = /@(everyone|here)/gi;
const USER_MENTION_RE = /<[@!&][0-9]+>/g;
const URL_RE = /https?:\/\/[^\s)]+/g;

export function escapeDiscord(text: string, max = 300): string {
  const clean = text
    .replace(USER_MENTION_RE, '[mention]')
    .replace(MENTION_RE, '@\u200b$1')
    .replace(/`/g, "'")
    .replace(/[\r\n]+/g, ' ')
    .slice(0, max);
  return clean;
}

export function escapePublic(text: string, max = 300): string {
  const clean = text
    .replace(USER_MENTION_RE, '[mention]')
    .replace(MENTION_RE, '@\u200b$1')
    .replace(/`/g, "'")
    .replace(URL_RE, '[link]')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, max);
  return clean;
}

export function commentMarker(runId: string): string {
  return `<!-- ventero-run:${runId} -->`;
}

function isoUtc(date: Date | string | null | undefined): string {
  if (!date) return 'n/a';
  const d = typeof date === 'string' ? new Date(date) : date;
  return Number.isFinite(d.getTime()) ? `${d.toISOString().slice(0, 19).replace('T', ' ')} UTC` : 'n/a';
}

function elapsed(start: Date | string, end: Date | string | null | undefined): string {
  const a = new Date(start).getTime();
  const b = end ? new Date(end).getTime() : Date.now();
  const sec = Math.max(0, Math.floor((b - a) / 1000));
  return `${String(Math.floor(sec / 60)).padStart(2, '0')}m ${String(sec % 60).padStart(2, '0')}s`;
}

export interface MetricSummary {
  primary: { metric: string; value: number; baseline?: number; delta?: number } | null;
  pending: boolean;
  metrics: Record<string, number>;
}

export function summarizeMetrics(
  metrics: Record<string, number>,
  primaryMetric: string | undefined,
  baseline: Record<string, number> | undefined,
  comparable: boolean,
): MetricSummary {
  if (!primaryMetric || typeof metrics[primaryMetric] !== 'number') {
    return { primary: null, pending: true, metrics };
  }
  const value = metrics[primaryMetric];
  const base = comparable && baseline && typeof baseline[primaryMetric] === 'number' ? baseline[primaryMetric] : undefined;
  return {
    primary: {
      metric: primaryMetric,
      value,
      baseline: base,
      delta: base === undefined ? undefined : Number((value - base).toFixed(4)),
    },
    pending: false,
    metrics,
  };
}

export interface RunDisplay {
  run: RunRowLike;
  state: string;
  latestIssue: string | null;
  events: Array<{ kind: string; created_at: Date | string }>;
  metrics?: MetricSummary;
  result?: Record<string, unknown>;
}

export function renderPrComment(display: RunDisplay, threadLinkApproved: boolean): string {
  const { run, state } = display;
  const lines: string[] = [];
  lines.push(commentMarker(run.id));
  lines.push(`### Ventero ${run.display_id} · ${escapePublic(state, 40)}`);
  lines.push('');
  lines.push(`- Run: \`${run.display_id}\``);
  lines.push(`- Commit: [${run.head_sha.slice(0, 7)}](https://github.com/${run.repo}/commit/${run.head_sha})`);
  lines.push(`- Profile: \`${escapePublic(run.profile_name, 64)}@${escapePublic(run.profile_version, 32)}\``);
  lines.push(`- State: \`${escapePublic(state, 40)}\``);
  lines.push(`- Last update: ${isoUtc(run.updated_at)}`);
  lines.push(`- Elapsed: ${elapsed(run.created_at, run.terminal_at)}`);
  if (run.execution_mode === 'simulation') {
    lines.push('- Result simulated · Excluded from official rankings');
  }
  if (display.latestIssue) lines.push(`- Latest issue: ${escapePublic(display.latestIssue, 240)}`);
  if (display.metrics && display.metrics.primary) {
    const m = display.metrics.primary;
    let metricLine = `- Validation ${escapePublic(m.metric, 40)} ${m.value}`;
    if (m.baseline !== undefined && m.delta !== undefined) {
      metricLine += ` · Baseline ${m.baseline} · Delta ${m.delta > 0 ? '+' : ''}${m.delta}`;
    }
    lines.push(metricLine);
  } else if (state === 'COMPLETED') {
    lines.push('- Validation pending — required metric was not reported.');
  }
  if (display.events.length) {
    const history = display.events
      .slice(-8)
      .map((e) => `${new Date(e.created_at).toISOString().slice(11, 16)} ${e.kind}`)
      .join(' → ');
    lines.push(`- Events: ${history}`);
  }
  if (threadLinkApproved && run.thread_id) {
    lines.push(`- Discord thread: https://discord.com/channels/${run.guild_id}/${run.thread_id}`);
  }
  lines.push('');
  lines.push('_Updated by Ventero. No raw logs or private identifiers are published here._');
  return lines.join('\n');
}

export function renderParentSummary(display: RunDisplay, prCommentLink: string | null): string {
  const { run, state } = display;
  const lines = [
    `**Ventero DEV · ${run.display_id} · PR #${run.pr_number} @ ${run.head_sha.slice(0, 7)} · ${escapeDiscord(state, 40)}**`,
    feelLine(run, display),
    `Elapsed ${elapsed(run.created_at, run.terminal_at)} · Last update ${isoUtc(run.updated_at)}`,
  ];
  if (display.latestIssue) lines.push(`Issue: ${escapeDiscord(display.latestIssue, 240)}`);
  if (prCommentLink) lines.push(`PR conversation: ${prCommentLink}`);
  if (run.execution_mode === 'simulation') lines.push('Result simulated · Excluded from official rankings');
  return lines.filter(Boolean).join('\n');
}

function feelLine(run: RunRowLike, display: RunDisplay): string {
  const attempt = typeof display.result?.attempt === 'number' ? display.result.attempt : 1;
  const parts = [`Profile ${escapeDiscord(run.profile_name, 48)}@${escapeDiscord(run.profile_version, 24)}`, `Attempt ${attempt}`];
  if (display.metrics?.primary) {
    const m = display.metrics.primary;
    let metric = `${m.metric} ${m.value}`;
    if (m.baseline !== undefined && m.delta !== undefined) {
      metric += ` · Baseline ${m.baseline} · Delta ${m.delta > 0 ? '+' : ''}${m.delta}`;
    }
    parts.push(metric);
  } else if (display.state === 'COMPLETED') {
    parts.push('Validation pending');
  }
  return parts.join(' · ');
}

export function renderThreadMilestone(display: RunDisplay, message?: string): string {
  const { run, state } = display;
  const lines = [`**${run.display_id} · ${escapeDiscord(state, 40)}** · ${run.head_sha.slice(0, 7)}`];
  if (message) lines.push(escapeDiscord(message, 500));
  if (display.latestIssue) lines.push(`Issue: ${escapeDiscord(display.latestIssue, 260)}`);
  lines.push(`Updated ${isoUtc(run.updated_at)} · Elapsed ${elapsed(run.created_at, run.terminal_at)}`);
  return lines.join('\n');
}
