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

import { and, eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { runDeliveries, runs } from '$lib/db/schema';
import {
  DiscordRestError,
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
import {
  renderParentSummary,
  renderPrComment,
  renderThreadMilestone,
  commentMarker,
  summarizeMetrics,
} from './format';
import {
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

function apiConfig(fetchImpl?: typeof fetch) {
  const cfg = discordBotConfig();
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

async function displayFor(run: RunRowLike) {
  const events = await listRunEvents(run.id, 40);
  const result = (run.result ?? {}) as Record<string, unknown>;
  const metricsRaw = result.metrics && typeof result.metrics === 'object' ? (result.metrics as Record<string, number>) : {};
  const profiles = await loadRunProfiles();
  const profile = profileForRun(run, profiles);
  const metrics = summarizeMetrics(
    metricsRaw,
    profile?.primaryMetric,
    profile?.baseline,
    profile?.metricComparable === true,
  );
  const latestIssue =
    typeof result.latest_issue === 'string'
      ? result.latest_issue
      : typeof run.reason === 'string'
        ? run.reason
        : null;
  return {
    run,
    state: run.execution_state,
    latestIssue,
    events,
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
): Promise<DiscordMessage> {
  try {
    const recent = await discordListChannelMessages(botToken, channelId, fetchImpl);
    const found = recent.find((m) => m.nonce === nonce);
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
  const { discordRest } = await import('$lib/server/discord/rest');
  return discordRest<DiscordMessage[]>(`/channels/${channelId}/messages?limit=50`, { botToken, fetchImpl });
}

/** Recover a lost Discord thread id from the parent message before creating a new one. */
async function ensureThread(
  run: RunRowLike,
  content: string,
  deps: DeliveryDeps,
): Promise<{ threadId: string; parentMessageId: string; created: boolean }> {
  const { cfg, fetchImpl } = apiConfig(deps.fetchImpl);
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
      const thread = await startThreadFromMessage(
        cfg.botToken,
        run.channel_id,
        run.parent_message_id,
        run.thread_name,
        fetchImpl,
      );
      return { threadId: thread.id, parentMessageId: run.parent_message_id, created: true };
    }
  }
  // Lost parent message: post a new parent with a stable nonce, then thread from it.
  const parent = await postMessageOnce(cfg.botToken, run.channel_id, content, `vrun-${run.id.slice(0, 16)}-p`, fetchImpl);
  const thread = await startThreadFromMessage(
    cfg.botToken,
    run.channel_id,
    parent.id,
    run.thread_name,
    fetchImpl,
  );
  return { threadId: thread.id, parentMessageId: parent.id, created: true };
}

async function updateParent(
  run: RunRowLike,
  content: string,
  deps: DeliveryDeps,
): Promise<string> {
  const { cfg, fetchImpl } = apiConfig(deps.fetchImpl);
  const thread = await ensureThread(run, content, deps);
  if (thread.created) {
    await db
      .update(runs)
      .set({ parent_message_id: thread.parentMessageId, thread_id: thread.threadId, updated_at: new Date() })
      .where(eq(runs.id, run.id));
  }
  try {
    await editChannelMessage(cfg.botToken, run.channel_id, thread.parentMessageId, content, { fetchImpl });
  } catch (e) {
    if (e instanceof DiscordRestError && e.status === 404) {
      // Parent deleted: show degraded delivery; do not create a replacement silently.
      throw new DiscordRestError('Discord parent message is missing', e.status, e.code);
    }
    throw e;
  }
  return thread.parentMessageId;
}

async function deliverThread(run: RunRowLike, delivery: RunDeliveryRow, deps: DeliveryDeps): Promise<string | null> {
  const display = await displayFor(run);
  const content = renderThreadMilestone(display);
  const { cfg, fetchImpl } = apiConfig(deps.fetchImpl);
  const existing = await db.select().from(runs).where(eq(runs.id, run.id)).limit(1);
  let current = existing[0] ?? run;
  if (!current.thread_id) {
    const thread = await ensureThread(current, content, deps);
    await db
      .update(runs)
      .set({ parent_message_id: thread.parentMessageId, thread_id: thread.threadId, updated_at: new Date() })
      .where(eq(runs.id, run.id));
    current = { ...current, parent_message_id: thread.parentMessageId, thread_id: thread.threadId };
  }
  try {
    await unarchiveThread(cfg.botToken, current.thread_id!, fetchImpl);
    await joinThread(cfg.botToken, current.thread_id!, fetchImpl);
    const msg = await postMessageOnce(cfg.botToken, current.thread_id!, content, `vrun-${run.id.slice(0, 16)}-t${delivery.seq}`, fetchImpl);
    return msg.id;
  } catch (e) {
    if (e instanceof DiscordRestError && (e.status === 404 || e.status === 403)) {
      throw new DiscordRestError('Discord thread is missing or inaccessible', e.status, e.code);
    }
    throw e;
  }
}

async function deliverGitHub(run: RunRowLike, delivery: RunDeliveryRow, deps: DeliveryDeps): Promise<string> {
  const cfg = deps.githubConfig ?? getGitHubConfig();
  const client = deps.github ?? getGitHubClient();
  const fetchImpl = deps.githubFetchImpl ?? deps.fetchImpl;
  const profiles = await loadRunProfiles();
  const profile = profileForRun(run, profiles);
  const display = await displayFor(run);
  const body = renderPrComment(display, profile?.discordLinkApproved === true);
  if (run.pr_comment_id) {
    await client.updateComment(cfg, run.repo, run.pr_comment_id, body, fetchImpl);
    return run.pr_comment_id;
  }
  // Recover a lost comment id by invisible marker, only if authored by the bot.
  try {
    const marker = commentMarker(run.id);
    const existing = await client.listComments(cfg, run.repo, run.pr_number, fetchImpl);
    const found = existing.find((c) => c.isBot && c.body.includes(marker));
    if (found) {
      await client.updateComment(cfg, run.repo, found.id, body, fetchImpl);
      await db.update(runs).set({ pr_comment_id: found.id, updated_at: new Date() }).where(eq(runs.id, run.id));
      return found.id;
    }
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) {
      // Not fatal for comment recovery; fall through to create.
    } else if (e instanceof GitHubError && e.permanent) {
      throw e;
    }
  }
  const id = await client.createComment(cfg, run.repo, run.pr_number, body, fetchImpl);
  await db.update(runs).set({ pr_comment_id: id, updated_at: new Date() }).where(eq(runs.id, run.id));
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
    await markDeliveryFailed(delivery.id, 'run missing');
    return { processed: true, deliveryId: delivery.id };
  }
  try {
    if (delivery.destination === 'discord.parent') {
      const profiles = await loadRunProfiles();
      const profile = profileForRun(run, profiles);
      const display = await displayFor(run);
      const content = renderParentSummary(display, prCommentUrl(run));
      await updateParent(run, content, deps);
      // A parent summary delivery also creates the Discord thread if missing.
      if (!run.thread_id) {
        const [fresh] = await db.select().from(runs).where(eq(runs.id, run.id)).limit(1);
        if (fresh && !fresh.thread_id) {
          const thread = await ensureThread(fresh, content, deps);
          await db
            .update(runs)
            .set({ parent_message_id: thread.parentMessageId, thread_id: thread.threadId, updated_at: new Date() })
            .where(eq(runs.id, run.id));
        }
      }
      void profile;
      await markDeliverySent(delivery.id, run.thread_id ?? null);
    } else if (delivery.destination === 'discord.thread') {
      const remoteId = await deliverThread(run, delivery, deps);
      await markDeliverySent(delivery.id, remoteId);
    } else {
      const remoteId = await deliverGitHub(run, delivery, deps);
      await markDeliverySent(delivery.id, remoteId);
    }
    return { processed: true, deliveryId: delivery.id };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (isTransient(e)) {
      await markDeliveryRetry(delivery.id, message, new Date(now.getTime() + retryDelayMs(delivery.attempts)));
    } else {
      await markDeliveryFailed(delivery.id, message);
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
