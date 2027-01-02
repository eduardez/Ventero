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
import { sanitizeForDiscord, sanitizeForPublic } from '$lib/server/logs/sanitize';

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
  events: Array<{ kind: string; created_at: Date | string; detail?: unknown }>;
  metrics?: MetricSummary;
  result?: Record<string, unknown>;
}

/** Latest bounded console-log lines carried by `run.log` events. */
export function latestLogExcerpt(events: RunDisplay['events']): { lines: string[]; truncated: boolean } {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event.kind !== 'run.log') continue;
    const detail = (event.detail ?? {}) as Record<string, unknown>;
    const lines = Array.isArray(detail.lines) ? detail.lines.filter((l): l is string => typeof l === 'string') : [];
    return { lines, truncated: detail.truncated === true };
  }
  return { lines: [], truncated: false };
}

function gpuLines(run: RunRowLike, events: RunDisplay['events']): { names: string[]; uuids: string[] } {
  const result = (run.result ?? {}) as Record<string, unknown>;
  const fromResult = result.gpu && typeof result.gpu === 'object' ? (result.gpu as Record<string, unknown>) : null;
  let names: string[] = Array.isArray(fromResult?.model)
    ? (fromResult!.model as unknown[]).filter((n): n is string => typeof n === 'string')
    : typeof fromResult?.model === 'string'
      ? [fromResult.model]
      : [];
  let uuids: string[] = Array.isArray(fromResult?.uuid)
    ? (fromResult!.uuid as unknown[]).filter((n): n is string => typeof n === 'string')
    : typeof fromResult?.uuid === 'string'
      ? [fromResult.uuid]
      : [];
  if (!names.length && !uuids.length) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (events[i].kind !== 'run.worker_assigned') continue;
      const detail = (events[i].detail ?? {}) as Record<string, unknown>;
      names = Array.isArray(detail.gpu_names) ? (detail.gpu_names as unknown[]).filter((n): n is string => typeof n === 'string') : [];
      uuids = Array.isArray(detail.gpu_uuids) ? (detail.gpu_uuids as unknown[]).filter((n): n is string => typeof n === 'string') : [];
      break;
    }
  }
  return { names, uuids };
}

const MAX_PR_EXCERPT_LINES = 25;

export function renderPrComment(
  display: RunDisplay,
  threadLinkApproved: boolean,
  opts: { logExcerptPublic?: boolean; profile?: { image?: string; imageDigest?: string; maxRuntimeMinutes?: number } | null } = {},
): string {
  const { run, state } = display;
  const lines: string[] = [];
  lines.push(commentMarker(run.id));
  lines.push(`### Ventero ${run.display_id} · ${escapePublic(state, 40)}`);
  lines.push('');
  lines.push(`- Run: \`${run.display_id}\``);
  lines.push(`- Commit: [${run.head_sha.slice(0, 7)}](https://github.com/${run.repo}/commit/${run.head_sha})`);
  lines.push(`- Base: ${run.base_sha.slice(0, 7)}`);
  lines.push(`- Profile: \`${escapePublic(run.profile_name, 64)}@${escapePublic(run.profile_version, 32)}\``);
  if (opts.profile?.image) {
    const digest = opts.profile.imageDigest ? ` @ \`${opts.profile.imageDigest.slice(0, 19)}…\`` : '';
    lines.push(`- Image: \`${escapePublic(opts.profile.image, 120)}\`${digest}`);
  }
  lines.push(`- State: \`${escapePublic(state, 40)}\``);
  lines.push(`- Last update: ${isoUtc(run.updated_at)}`);
  lines.push(`- Elapsed: ${elapsed(run.created_at, run.terminal_at)}`);
  if (opts.profile?.maxRuntimeMinutes) lines.push(`- Runtime cap: ${opts.profile.maxRuntimeMinutes} min`);
  if (run.execution_mode === 'simulation') {
    lines.push('- Result simulated · Excluded from official rankings');
  }
  const gpu = gpuLines(run, display.events);
  if (gpu.names.length || gpu.uuids.length) {
    const model = gpu.names.length ? escapePublic(gpu.names.join(', '), 120) : 'unknown model';
    const uuids = gpu.uuids.length ? gpu.uuids.map((u) => `\`${escapePublic(u, 64)}\``).join(', ') : 'no UUID evidence';
    lines.push(`- GPU: ${model} · ${uuids}`);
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
  if (opts.logExcerptPublic) {
    const excerpt = latestLogExcerpt(display.events);
    if (excerpt.lines.length) {
      const safe = excerpt.lines
        .slice(-MAX_PR_EXCERPT_LINES)
        .map((l) => sanitizeForPublic(l, 300));
      lines.push('');
      lines.push('<details><summary>Sanitized log excerpt (last lines, best-effort redaction)</summary>');
      lines.push('');
      lines.push('```text');
      lines.push(...safe);
      lines.push('```');
      if (excerpt.truncated || excerpt.lines.length > MAX_PR_EXCERPT_LINES) {
        lines.push('_Excerpt truncated; full logs stay in ClearML._');
      }
      lines.push('');
      lines.push('</details>');
    }
  }
  if (threadLinkApproved && run.thread_id) {
    lines.push(`- Discord thread: https://discord.com/channels/${run.guild_id}/${run.thread_id}`);
  }
  lines.push('');
  lines.push(
    opts.logExcerptPublic
      ? '_Updated by Ventero. Shared excerpt is bounded and best-effort redacted; full logs stay in ClearML._'
      : '_Updated by Ventero. No raw logs or private identifiers are published here._',
  );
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
  const gpu = gpuLines(run, display.events);
  if (gpu.names.length) lines.push(`GPU: ${escapeDiscord(gpu.names.join(', '), 120)}`);
  if (display.metrics?.primary) {
    const m = display.metrics.primary;
    lines.push(`Metric: ${escapeDiscord(m.metric, 40)} ${m.value}${m.delta !== undefined ? ` (Δ ${m.delta > 0 ? '+' : ''}${m.delta})` : ''}`);
  }
  lines.push(`Updated ${isoUtc(run.updated_at)} · Elapsed ${elapsed(run.created_at, run.terminal_at)}`);
  return lines.join('\n');
}

/** Thread log excerpt message: state header + bounded sanitized lines (Discord 2000-char cap). */
export function renderThreadLog(display: RunDisplay, logLines: readonly string[]): string {
  const { run, state } = display;
  const header = `**${run.display_id} · ${escapeDiscord(state, 40)} · logs**`;
  const safe = logLines.map((l) => sanitizeForDiscord(l, 180));
  const body = safe.length ? `\`\`\`text\n${safe.join('\n')}\n\`\`\`` : '_No new log lines._';
  const full = `${header}\n${body}`;
  return full.length > 1900 ? `${full.slice(0, 1880)}\n…` : full;
}
