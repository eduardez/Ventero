/**
 * File: src/lib/server/runs/delivery.ts
 * Purpose: Delivery worker for the run outbox: renders Discord thread/parent
 *          messages and the public-safe GitHub PR comment, serialized per
 *          destination, retrying 429/transient errors with backoff and holding
 *          permanent denials for admin replay. Discord thread messages use a
 *          stable nonce; the PR comment carries an invisible marker and is
 *          recovered only when authored by the bot.
 * Backlinks: src/lib/server/runs/store.ts, src/lib/server/runs/format.ts,
 *            src/lib/server/discord/rest.ts, src/lib/server/github/client.ts,
 *            src/lib/server/runs/service.ts
 * Last: 2027-01-01
 */

import { createHash } from 'node:crypto';
import { and, eq, ne, sql } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { runDeliveries, runEvents, runs } from '$lib/db/schema';
import {
  DiscordRestError,
  discordRest,
  editChannelMessage,
  getChannelMessage,
  joinThread,
  postChannelMessage,
  startThreadFromMessage,
  unarchiveThread,
  type DiscordMessage,
} from '$lib/server/discord/rest';
import { GitHubError, getGitHubClient, getGitHubConfig, type GitHubClient, type GitHubConfig } from '$lib/server/github/client';
import { discordBotConfig } from '$lib/server/discord/config';
import { runtimeDiscordConfig } from '$lib/server/integrations/runtime';
import {
  renderParentSummary,
  renderPrComment,
  renderThreadLog,
  renderThreadMilestone,
  commentMarker,
  latestLogExcerpt,
  summarizeMetrics,
} from './format';
import {
  TERMINAL_EXECUTION_STATES,
  claimNextDelivery,
  listRunEvents,
  markDeliveryFailed,
  markDeliveryRetry,
  markDeliverySent,
} from './store';
import type { RunDeliveryRow, RunRowLike } from './types';
import { loadRunProfiles, type RunProfile } from './config';

export interface DeliveryDeps {
  fetchImpl?: typeof fetch;
  githubFetchImpl?: typeof fetch;
  github?: GitHubClient;
  githubConfig?: GitHubConfig;
  now?: () => number;
}

async function apiConfig(fetchImpl?: typeof fetch) {
  const base = discordBotConfig();
  let cfg = base;
  try {
    const db = await runtimeDiscordConfig();
    cfg = { ...base, allowedChannelIds: db.allowedChannelIds.length ? db.allowedChannelIds : base.allowedChannelIds, submissionsEnabled: base.submissionsEnabled && db.submissionsEnabled };
  } catch {
    /* env-only fallback */
  }
  return { cfg, fetchImpl };
}

function profileForRun(run: RunRowLike, profiles: RunProfile[]): RunProfile | null {
  return (
    profiles.find(
      (p) =>
        p.name === run.profile_name &&
        p.version === run.profile_version &&
        p.repositoryId === run.repository_id,
    ) ?? null
  );
}

class DeliveryClaimLost extends Error {}

const TERMINAL_STATES: readonly string[] = TERMINAL_EXECUTION_STATES;
const EVENT_STATES: Record<string, string> = {
  'run.authorized': 'PENDING',
  'run.queued': 'QUEUED',
  'run.running': 'RUNNING',
  'run.completed': 'COMPLETED',
  'run.cancelled': 'CANCELLED',
  'run.failed': 'FAILED',
};

function stateForEvent(event: { kind: string; detail: unknown } | null): string | null {
  if (!event) return null;
  if (event.kind === 'policy.blocked') return 'FAILED';
  if (event.kind === 'run.failed') {
    const detail = (event.detail ?? {}) as Record<string, unknown>;
    if (typeof detail.state === 'string' && TERMINAL_STATES.includes(detail.state)) return detail.state;
  }
  return EVENT_STATES[event.kind] ?? null;
}

function isTerminalEvent(event: { kind: string; detail: unknown } | null): boolean {
  const state = stateForEvent(event);
  return state !== null && TERMINAL_STATES.includes(state);
}

async function eventForDelivery(runId: string, seq: number) {
  const [event] = await db
    .select()
    .from(runEvents)
    .where(and(eq(runEvents.run_id, runId), eq(runEvents.seq, seq)))
    .limit(1);
  return event ?? null;
}

/**
 * Render a delivery with the state it represents, not the run's latest state.
 * Draining a backlog after completion must not turn every queued milestone into
 * another identical terminal message.
 */
async function displayFor(run: RunRowLike, delivery?: RunDeliveryRow) {
  const events = await listRunEvents(run.id, 40);
  const event = delivery ? await eventForDelivery(run.id, delivery.seq) : null;
  const state = stateForEvent(event) ?? run.execution_state;
  const terminal = TERMINAL_STATES.includes(state);
  const snapshot: RunRowLike = event
    ? {
        ...run,
        execution_state: state,
        updated_at: event.created_at,
        terminal_at: terminal ? (run.terminal_at ?? event.created_at) : event.created_at,
        result: terminal ? run.result : ({} as RunRowLike['result']),
      }
    : run;
  const result = (snapshot.result ?? {}) as Record<string, unknown>;
  const metricsRaw =
    terminal && result.metrics && typeof result.metrics === 'object'
      ? (result.metrics as Record<string, number>)
      : {};
  const profiles = await loadRunProfiles();
  const profile = profileForRun(snapshot, profiles);
  const metrics = summarizeMetrics(
    metricsRaw,
    profile?.primaryMetric,
    profile?.baseline,
    profile?.metricComparable === true,
  );
  const latestIssue = terminal
    ? typeof result.latest_issue === 'string'
      ? result.latest_issue
      : typeof run.reason === 'string'
        ? run.reason
        : null
    : null;
  return {
    run: snapshot,
    state,
    latestIssue,
    events: delivery ? events.filter((e) => e.seq <= delivery.seq) : events,
    metrics,
    result,
  };
}

function prCommentUrl(run: RunRowLike): string | null {
  if (!run.pr_comment_id) return null;
  return `https://github.com/${run.repo}/pull/${run.pr_number}#issuecomment-${run.pr_comment_id}`;
}

function isTransient(e: unknown): boolean {
  if (e instanceof DiscordRestError) return e.status === 429 || e.status >= 500 || e.status === 0;
  if (e instanceof GitHubError) {
    if (e.permanent) return false;
    return e.status === 429 || (e.status !== null && e.status >= 500);
  }
  // Configuration and validation failures will not heal by retrying.
  const message = e instanceof Error ? e.message : String(e);
  if (/not configured|must be http|must be a valid URL/i.test(message)) return false;
  return true;
}

function retryDelayMs(attempts: number): number {
  return Math.min(5 * 60_000, 15_000 * 2 ** Math.max(0, attempts - 1));
}

/**
 * Discord stores only the first 25 nonce characters. Terminal deliveries share
 * one nonce per run so duplicate terminal rows cannot post twice. Keep the
 * historical per-seq nonce when it fits (also read it on terminal retries for
 * messages posted before this change); hash longer seqs so truncation cannot
 * collide.
 */
function threadNonce(runId: string, seq: number, terminal: boolean): string {
  if (terminal) return `vrun-${runId.slice(0, 16)}-end`;
  const legacy = `vrun-${runId.slice(0, 16)}-t${seq}`;
  if (legacy.length <= 25) return legacy;
  const digest = createHash('sha256').update(`${runId}:${seq}`).digest('hex').slice(0, 12);
  return `vt-${seq.toString(36)}-${digest}`;
}

/** Historical nonce used by terminal messages posted before the shared suffix. */
function legacyThreadNonce(runId: string, seq: number): string | null {
  const legacy = `vrun-${runId.slice(0, 16)}-t${seq}`;
  return legacy.length <= 25 ? legacy : null;
}

/**
 * Post with idempotency: Discord may have accepted a message whose response was
 * lost. List recent channel messages and reuse one carrying the same nonce
 * before posting again.
 */
async function postMessageOnce(
  botToken: string,
  channelId: string,
  content: string,
  nonce: string,
  fetchImpl?: typeof fetch,
  recoveryNonces: string[] = [],
): Promise<DiscordMessage> {
  const wireNonce = nonce.slice(0, 25);
  const recovery = recoveryNonces.map((value) => value.slice(0, 25));
  try {
    const recent = await discordListChannelMessages(botToken, channelId, fetchImpl);
    const found = recent.find((m) => m.nonce === wireNonce || (m.nonce !== undefined && recovery.includes(m.nonce)));
    if (found) return found;
  } catch {
    // Listing is best-effort; a failed list must not block an idempotent post.
  }
  return postChannelMessage(botToken, channelId, content, { nonce, fetchImpl });
}

async function discordListChannelMessages(
  botToken: string,
  channelId: string,
  fetchImpl?: typeof fetch,
): Promise<DiscordMessage[]> {
  return discordRest<DiscordMessage[]>(`/channels/${channelId}/messages?limit=50`, { botToken, fetchImpl });
}

async function sentTerminalDelivery(
  runId: string,
  destination: string,
  excludeId: string,
): Promise<{ id: string; remoteId: string | null } | null> {
  const [row] = await db
    .select({ id: runDeliveries.id, remoteId: runDeliveries.remote_id })
    .from(runDeliveries)
    .where(
      and(
        eq(runDeliveries.run_id, runId),
        eq(runDeliveries.destination, destination),
        eq(runDeliveries.status, 'sent'),
        sql`(${runDeliveries.kind} = 'terminal' or ${runDeliveries.seq} in (select seq from run_events where run_id = ${runId} and kind in ('run.completed', 'run.failed', 'run.cancelled', 'policy.blocked')))`,
        ne(runDeliveries.id, excludeId),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Serialize remote writes per run+backend across workers and re-check the
 * current claim, so a worker whose lease expired cannot post/edit after a
 * concurrent drain already took over.
 */
async function withDeliveryLock<T>(
  delivery: RunDeliveryRow,
  scope: 'discord' | 'github',
  send: () => Promise<T>,
): Promise<T> {
  const key = `run-delivery:${delivery.run_id}:${scope}`;
  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`);
    const [current] = await tx
      .select({ status: runDeliveries.status, attempts: runDeliveries.attempts })
      .from(runDeliveries)
      .where(eq(runDeliveries.id, delivery.id))
      .limit(1);
    if (!current || current.status !== 'claimed' || current.attempts !== delivery.attempts) return null;
    return { value: await send() };
  });
  if (!result) throw new DeliveryClaimLost('delivery claim was superseded');
  return result.value;
}

/** Recover a lost Discord thread id from the parent message before creating a new one. */
async function ensureThread(
  run: RunRowLike,
  content: string,
  deps: DeliveryDeps,
  delivery: RunDeliveryRow,
): Promise<{ threadId: string; parentMessageId: string; created: boolean }> {
  const { cfg, fetchImpl } = await apiConfig(deps.fetchImpl);
  if (run.thread_id) {
    try {
      await unarchiveThread(cfg.botToken, run.thread_id, fetchImpl);
      await joinThread(cfg.botToken, run.thread_id, fetchImpl);
      return { threadId: run.thread_id, parentMessageId: run.parent_message_id ?? '', created: false };
    } catch (e) {
      if (e instanceof DiscordRestError && (e.status === 404 || e.status === 403)) {
        // Thread deleted or inaccessible: degraded delivery, never auto-recreate.
        throw new DiscordRestError('Discord thread is missing or inaccessible', e.status, e.code);
      }
      throw e;
    }
  }
  if (run.parent_message_id) {
    const parent = await getChannelMessage(cfg.botToken, run.channel_id, run.parent_message_id, fetchImpl);
    if (parent) {
      const thread = await withDeliveryLock(delivery, 'discord', () =>
        startThreadFromMessage(cfg.botToken, run.channel_id, run.parent_message_id!, run.thread_name, fetchImpl),
      );
      return { threadId: thread.id, parentMessageId: run.parent_message_id, created: true };
    }
    throw new DiscordRestError('Discord parent message is missing or inaccessible', 404);
  }
  // Persist the parent before creating its thread so a retry can recover it.
  const parent = await withDeliveryLock(delivery, 'discord', () =>
    postMessageOnce(cfg.botToken, run.channel_id, content, `vrun-${run.id.slice(0, 16)}-p`, fetchImpl),
  );
  await db.update(runs).set({ parent_message_id: parent.id, updated_at: new Date() }).where(eq(runs.id, run.id));
  const thread = await withDeliveryLock(delivery, 'discord', () =>
    startThreadFromMessage(cfg.botToken, run.channel_id, parent.id, run.thread_name, fetchImpl),
  );
  return { threadId: thread.id, parentMessageId: parent.id, created: true };
}

async function updateParent(
  run: RunRowLike,
  content: string,
  deps: DeliveryDeps,
  delivery: RunDeliveryRow,
): Promise<string> {
  const { cfg, fetchImpl } = await apiConfig(deps.fetchImpl);
  const thread = await ensureThread(run, content, deps, delivery);
  if (thread.created) {
    await db
      .update(runs)
      .set({ parent_message_id: thread.parentMessageId, thread_id: thread.threadId, updated_at: new Date() })
      .where(eq(runs.id, run.id));
  }
  try {
    await withDeliveryLock(delivery, 'discord', async () => {
      if (await sentTerminalDelivery(run.id, 'discord.parent', delivery.id)) return;
      await editChannelMessage(cfg.botToken, run.channel_id, thread.parentMessageId, content, { fetchImpl });
    });
  } catch (e) {
    if (e instanceof DiscordRestError && e.status === 404) {
      // Parent deleted: show degraded delivery; do not create a replacement silently.
      throw new DiscordRestError('Discord parent message is missing', e.status, e.code);
    }
    throw e;
  }
  return thread.parentMessageId;
}

/**
 * Thread edit-vs-post rule: a log delivery edits the current thread status
 * message in place only while the run stays in the same state; any state
 * transition (or a first update with no status message yet) posts a new
 * message and becomes the new status anchor. This preserves the historical
 * milestone/terminal nonce contract (one new post per state transition).
 */
async function deliverThread(run: RunRowLike, delivery: RunDeliveryRow, deps: DeliveryDeps): Promise<string | null> {
  const display = await displayFor(run, delivery);
  const logDelivery = delivery.kind === 'log';
  const content = logDelivery
    ? renderThreadLog(display, latestLogExcerpt(display.events).lines)
    : renderThreadMilestone(display);
  const terminal = delivery.kind === 'terminal' || TERMINAL_STATES.includes(display.state);
  const { cfg, fetchImpl } = await apiConfig(deps.fetchImpl);
  const existing = await db.select().from(runs).where(eq(runs.id, run.id)).limit(1);
  let current = existing[0] ?? run;
  if (!current.thread_id) {
    const thread = await ensureThread(current, content, deps, delivery);
    await db
      .update(runs)
      .set({ parent_message_id: thread.parentMessageId, thread_id: thread.threadId, updated_at: new Date() })
      .where(eq(runs.id, run.id));
    current = { ...current, parent_message_id: thread.parentMessageId, thread_id: thread.threadId };
  }
  try {
    await unarchiveThread(cfg.botToken, current.thread_id!, fetchImpl);
    await joinThread(cfg.botToken, current.thread_id!, fetchImpl);
    return await withDeliveryLock(delivery, 'discord', async () => {
      const sentTerminal = await sentTerminalDelivery(run.id, 'discord.thread', delivery.id);
      if (sentTerminal) return sentTerminal.remoteId;
      // Same-state edit: log deliveries reuse the thread's current status
      // message instead of posting a new one every interval.
      if (logDelivery && current.thread_status_message_id && !terminal) {
        try {
          await editChannelMessage(cfg.botToken, current.thread_id!, current.thread_status_message_id, content, { fetchImpl });
          return current.thread_status_message_id;
        } catch (e) {
          if (!(e instanceof DiscordRestError && e.status === 404)) throw e;
        }
      }
      const msg = await postMessageOnce(
        cfg.botToken,
        current.thread_id!,
        content,
        threadNonce(run.id, delivery.seq, terminal),
        fetchImpl,
        terminal && (await sentTerminalDelivery(run.id, 'discord.thread', delivery.id)) === null
          ? [legacyThreadNonce(run.id, delivery.seq)].filter((n): n is string => n !== null)
          : [],
      );
      if (!logDelivery) {
        await db.update(runs).set({ thread_status_message_id: msg.id }).where(eq(runs.id, run.id));
      }
      return msg.id;
    });
  } catch (e) {
    if (e instanceof DiscordRestError && (e.status === 404 || e.status === 403)) {
      throw new DiscordRestError('Discord thread is missing or inaccessible', e.status, e.code);
    }
    throw e;
  }
}

async function deliverGitHub(run: RunRowLike, delivery: RunDeliveryRow, deps: DeliveryDeps): Promise<string | null> {
  const cfg = deps.githubConfig ?? getGitHubConfig();
  const client = deps.github ?? getGitHubClient();
  const fetchImpl = deps.githubFetchImpl ?? deps.fetchImpl;
  const profiles = await loadRunProfiles();
  const profile = profileForRun(run, profiles);
  const display = await displayFor(run, delivery);
  const body = renderPrComment(display, profile?.discordLinkApproved === true, {
    logExcerptPublic: profile?.logExcerptPublic === true,
    profile: profile
      ? { image: profile.image, imageDigest: profile.imageDigest, maxRuntimeMinutes: profile.maxRuntimeMinutes }
      : null,
  });
  if (run.pr_comment_id) {
    return withDeliveryLock(delivery, 'github', async () => {
      const sentTerminal = await sentTerminalDelivery(run.id, 'github.comment', delivery.id);
      if (sentTerminal) return sentTerminal.remoteId ?? run.pr_comment_id;
      await client.updateComment(cfg, run.repo, run.pr_comment_id!, body, fetchImpl);
      return run.pr_comment_id;
    });
  }
  // A failed lookup is not evidence that the previous POST failed.
  const id = await withDeliveryLock(delivery, 'github', async () => {
    const sentTerminal = await sentTerminalDelivery(run.id, 'github.comment', delivery.id);
    if (sentTerminal) return sentTerminal.remoteId;
    const marker = commentMarker(run.id);
    const existing = await client.listComments(cfg, run.repo, run.pr_number, fetchImpl);
    const found = existing.find((c) => c.isBot && c.body.includes(marker));
    const id = found?.id ?? await client.createComment(cfg, run.repo, run.pr_number, body, fetchImpl);
    if (found) await client.updateComment(cfg, run.repo, id, body, fetchImpl);
    return id;
  });
  if (id) await db.update(runs).set({ pr_comment_id: id, updated_at: new Date() }).where(eq(runs.id, run.id));
  return id;
}

/** Process one due delivery. Returns whether a row was attempted. */
export async function processNextDelivery(
  workerId = 'ventero-run-delivery',
  deps: DeliveryDeps = {},
): Promise<{ processed: boolean; deliveryId?: string; error?: string }> {
  const now = new Date(deps.now?.() ?? Date.now());
  const delivery = await claimNextDelivery(workerId, now);
  if (!delivery) return { processed: false };
  const [run] = await db.select().from(runs).where(eq(runs.id, delivery.run_id)).limit(1);
  if (!run) {
    await markDeliveryFailed(delivery, 'run missing');
    return { processed: true, deliveryId: delivery.id };
  }
  try {
    const event = await eventForDelivery(run.id, delivery.seq);
    const terminalDelivery = delivery.kind === 'terminal' || isTerminalEvent(event);
    const sentTerminal = await sentTerminalDelivery(run.id, delivery.destination, delivery.id);
    if (sentTerminal) {
      await markDeliverySent(delivery, sentTerminal.remoteId);
      return { processed: true, deliveryId: delivery.id };
    }
    if (delivery.destination === 'discord.parent') {
      const display = await displayFor(run, delivery);
      const content = renderParentSummary(display, prCommentUrl(run));
      const parentId = await updateParent(run, content, deps, delivery);
      await markDeliverySent(delivery, parentId);
    } else if (delivery.destination === 'discord.thread') {
      const remoteId = await deliverThread(run, delivery, deps);
      await markDeliverySent(delivery, remoteId);
    } else {
      const remoteId = await deliverGitHub(run, delivery, deps);
      await markDeliverySent(delivery, remoteId);
    }
    return { processed: true, deliveryId: delivery.id };
  } catch (e) {
    if (e instanceof DeliveryClaimLost) {
      // Another worker owns this row now; do not touch it or end the drain
      // early while later rows may still be due.
      return { processed: true, deliveryId: delivery.id };
    }
    const message = e instanceof Error ? e.message : String(e);
    if (isTransient(e)) {
      await markDeliveryRetry(delivery, message, new Date(now.getTime() + retryDelayMs(delivery.attempts)));
    } else {
      await markDeliveryFailed(delivery, message);
    }
    await db
      .update(runs)
      .set({ notification_state: isTransient(e) ? 'retrying' : 'degraded', updated_at: new Date() })
      .where(eq(runs.id, run.id));
    return { processed: true, deliveryId: delivery.id, error: message };
  }
}

/** Drain due deliveries up to a bounded count. */
export async function drainRunDeliveries(limit = 25, deps: DeliveryDeps = {}): Promise<number> {
  let count = 0;
  for (let i = 0; i < limit; i += 1) {
    const result = await processNextDelivery('ventero-run-delivery', deps);
    if (!result.processed) break;
    count += 1;
  }
  return count;
}

/** Operator replay: return failed deliveries for a run to the queue. */
export async function replayRunDeliveries(runId: string): Promise<number> {
  const rows = await db
    .update(runDeliveries)
    .set({
      status: 'pending',
      next_attempt_at: new Date(),
      lease_owner: null,
      lease_expires_at: null,
      last_error: null,
      updated_at: new Date(),
    })
    .where(and(eq(runDeliveries.run_id, runId), eq(runDeliveries.status, 'failed')))
    .returning({ id: runDeliveries.id });
  if (rows.length) {
    await db.update(runs).set({ notification_state: 'pending', updated_at: new Date() }).where(eq(runs.id, runId));
  }
  return rows.length;
}
