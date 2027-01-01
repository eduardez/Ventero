/**
 * File: src/lib/server/discord/rest.ts
 * Purpose: Minimal Discord REST v10 client for bot operations: targeted guild
 *          member fetch (never list members), current-application check and
 *          guild command registration. Honors 429 retry_after with bounded
 *          retries and jitter. No privileged intents involved.
 * Backlinks: src/lib/server/discord/config.ts, src/lib/server/discord/interactions.ts,
 *            scripts/discord/**
 * Last: 2027-01-01
 */

export class DiscordRestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'DiscordRestError';
  }
}

const API_BASE = 'https://discord.com/api/v10';
const MAX_RETRIES = 2;

interface RestOptions {
  method?: string;
  body?: unknown;
  auth?: 'bot' | 'none';
  fetchImpl?: typeof fetch;
  retries?: number;
}

export async function discordRest<T>(
  path: string,
  options: RestOptions & { botToken: string },
): Promise<T> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const method = options.method ?? 'GET';
  const maxRetries = options.retries ?? MAX_RETRIES;
  const headers: Record<string, string> = {
    Authorization: options.auth === 'none' ? `Bearer ${options.botToken}` : `Bot ${options.botToken}`,
  };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';

  for (let attempt = 0; ; attempt += 1) {
    const res = await fetchImpl(`${API_BASE}${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    if (res.status === 429 && attempt < maxRetries) {
      let retryAfter = 1;
      try {
        const body = (await res.json()) as { retry_after?: number };
        if (typeof body.retry_after === 'number' && Number.isFinite(body.retry_after)) {
          retryAfter = Math.min(5, Math.max(0, body.retry_after));
        }
      } catch {
        // fall through to default backoff
      }
      const jitter = Math.random() * 0.25 * retryAfter;
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, (retryAfter + jitter) * 1000);
      await promise;
      continue;
    }
    const text = await res.text();
    if (!res.ok) {
      let code: string | undefined;
      let message = `Discord REST ${res.status}`;
      try {
        const parsed = JSON.parse(text) as { code?: number; message?: string };
        if (parsed.message) message = parsed.message;
        if (parsed.code !== undefined) code = String(parsed.code);
      } catch {
        // keep generic message
      }
      if (res.status === 403 || res.status === 404) {
        message = 'Discord resource is not accessible to this application (missing access or unknown member)';
      }
      throw new DiscordRestError(message, res.status, code);
    }
    return (text ? JSON.parse(text) : null) as T;
  }
}

export interface GuildMemberSummary {
  userId: string;
  roles: string[];
}

/** Targeted single-member lookup with bot authorization; never lists members. */
export async function fetchGuildMember(
  botToken: string,
  guildId: string,
  userId: string,
  fetchImpl?: typeof fetch,
): Promise<GuildMemberSummary> {
  const member = await discordRest<{ roles?: unknown }>(
    `/guilds/${guildId}/members/${userId}`,
    { botToken, fetchImpl },
  );
  return {
    userId,
    roles: Array.isArray(member.roles) ? member.roles.filter((r): r is string => typeof r === 'string') : [],
  };
}

export async function fetchApplicationIdentity(
  botToken: string,
  fetchImpl?: typeof fetch,
): Promise<{ id: string; name: string }> {
  const app = await discordRest<{ id: string; name: string }>('/oauth2/applications/@me', {
    botToken,
    fetchImpl,
  });
  return { id: app.id, name: app.name };
}

export interface DiscordMessage {
  id: string;
  channel_id?: string;
  content?: string;
  nonce?: string;
}

interface MessageOptions {
  method?: string;
  body?: unknown;
  fetchImpl?: typeof fetch;
  retries?: number;
}

async function discordMessageRequest<T extends DiscordMessage>(
  path: string,
  botToken: string,
  options: MessageOptions = {},
): Promise<T> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxRetries = options.retries ?? 2;
  const method = options.method ?? 'POST';
  const headers: Record<string, string> = {
    Authorization: `Bot ${botToken}`,
    'Content-Type': 'application/json',
  };
  for (let attempt = 0; ; attempt += 1) {
    const res = await fetchImpl(`${API_BASE}${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    if (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) {
      if (attempt < maxRetries) {
        let waitMs = 250 * (attempt + 1);
        if (res.status === 429) {
          try {
            const parsed = (await res.json()) as { retry_after?: number };
            if (typeof parsed.retry_after === 'number' && Number.isFinite(parsed.retry_after)) {
              waitMs = Math.min(5000, Math.max(0, parsed.retry_after * 1000));
            }
          } catch {
            // default backoff
          }
        }
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, waitMs);
        await promise;
        continue;
      }
      throw new DiscordRestError(`Discord REST ${res.status}`, res.status);
    }
    const text = await res.text();
    if (!res.ok) {
      let code: string | undefined;
      let message = `Discord REST ${res.status}`;
      try {
        const parsed = JSON.parse(text) as { code?: number; message?: string };
        if (parsed.message) message = parsed.message;
        if (parsed.code !== undefined) code = String(parsed.code);
      } catch {
        // keep generic message
      }
      if (res.status === 403 || res.status === 404) {
        message = 'Discord resource is not accessible to this application (missing access or unknown member)';
      }
      throw new DiscordRestError(message, res.status, code);
    }
    return (text ? JSON.parse(text) : null) as T;
  }
}

/** Post one bot message with an idempotency nonce where supported. */
export async function postChannelMessage(
  botToken: string,
  channelId: string,
  content: string,
  options: { nonce?: string; fetchImpl?: typeof fetch } = {},
): Promise<DiscordMessage> {
  return discordMessageRequest<DiscordMessage>(`/channels/${channelId}/messages`, botToken, {
    method: 'POST',
    body: {
      content: content.slice(0, 2000),
      allowed_mentions: { parse: [] },
      ...(options.nonce ? { nonce: options.nonce.slice(0, 25), enforce_nonce: true } : {}),
    },
    fetchImpl: options.fetchImpl,
  });
}

export async function editChannelMessage(
  botToken: string,
  channelId: string,
  messageId: string,
  content: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<DiscordMessage> {
  return discordMessageRequest<DiscordMessage>(`/channels/${channelId}/messages/${messageId}`, botToken, {
    method: 'PATCH',
    body: { content: content.slice(0, 2000), allowed_mentions: { parse: [] } },
    fetchImpl: options.fetchImpl,
  });
}

export async function getChannelMessage(
  botToken: string,
  channelId: string,
  messageId: string,
  fetchImpl?: typeof fetch,
): Promise<DiscordMessage | null> {
  try {
    return await discordMessageRequest<DiscordMessage>(
      `/channels/${channelId}/messages/${messageId}`,
      botToken,
      { method: 'GET', fetchImpl },
    );
  } catch (e) {
    if (e instanceof DiscordRestError && (e.status === 404 || e.status === 403)) return null;
    throw e;
  }
}

/** Start a public thread from an existing parent message. */
export async function startThreadFromMessage(
  botToken: string,
  channelId: string,
  messageId: string,
  name: string,
  fetchImpl?: typeof fetch,
): Promise<DiscordMessage> {
  const trimmed = name.slice(0, 100);
  try {
    return await discordMessageRequest<DiscordMessage>(
      `/channels/${channelId}/messages/${messageId}/threads`,
      botToken,
      { method: 'POST', body: { name: trimmed, auto_archive_duration: 1440 }, fetchImpl },
    );
  } catch (e) {
    // Existing thread for the same parent message: list active threads and recover it.
    if (e instanceof DiscordRestError && e.status === 400) {
      const channel = await discordRest<{ threads?: DiscordMessage[] }>(`/channels/${channelId}/threads/active`, {
        botToken,
        fetchImpl,
      }).catch(() => null);
      const found = channel?.threads?.find((t) => (t as unknown as { parent_id?: string }).parent_id === messageId);
      if (found) return found;
    }
    throw e;
  }
}

export async function joinThread(
  botToken: string,
  threadId: string,
  fetchImpl?: typeof fetch,
): Promise<void> {
  await discordRest(`/channels/${threadId}/thread-members/@me`, {
    botToken,
    method: 'PUT',
    fetchImpl,
  }).catch((e) => {
    if (e instanceof DiscordRestError && (e.status === 400 || e.status === 404)) return;
    throw e;
  });
}

/** Reopen an archived thread before posting; ignore if not archived. */
export async function unarchiveThread(
  botToken: string,
  threadId: string,
  fetchImpl?: typeof fetch,
): Promise<void> {
  const channel = await discordRest<{ thread_metadata?: { archived?: boolean } }>(`/channels/${threadId}`, {
    botToken,
    fetchImpl,
  }).catch(() => null);
  if (channel?.thread_metadata?.archived) {
    await discordRest(`/channels/${threadId}`, {
      botToken,
      method: 'PATCH',
      body: { archived: false },
      fetchImpl,
    });
  }
}

/** Targeted channel/member permission snapshot; never lists guild channels. */
export async function fetchGuildMemberOrNull(
  botToken: string,
  guildId: string,
  userId: string,
  fetchImpl?: typeof fetch,
): Promise<GuildMemberSummary | null> {
  try {
    return await fetchGuildMember(botToken, guildId, userId, fetchImpl);
  } catch (e) {
    if (e instanceof DiscordRestError && (e.status === 404 || e.status === 403)) return null;
    throw e;
  }
}

/** Update the original deferred interaction response using the interaction token. */
export async function editInteractionOriginal(
  applicationId: string,
  interactionToken: string,
  content: string,
  fetchImpl?: typeof fetch,
): Promise<void> {
  const doFetch = fetchImpl ?? fetch;
  const res = await doFetch(
    `${API_BASE}/webhooks/${applicationId}/${interactionToken}/messages/@original`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: content.slice(0, 2000), allowed_mentions: { parse: [] } }),
    },
  );
  if (!res.ok) {
    throw new DiscordRestError(`Discord interaction follow-up failed (${res.status})`, res.status);
  }
}

/** Post one ephemeral follow-up to a deferred interaction (flags 64). */
export async function followUpInteraction(
  applicationId: string,
  interactionToken: string,
  content: string,
  fetchImpl?: typeof fetch,
): Promise<void> {
  const doFetch = fetchImpl ?? fetch;
  const res = await doFetch(`${API_BASE}/webhooks/${applicationId}/${interactionToken}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      content: content.slice(0, 2000),
      flags: 64,
      allowed_mentions: { parse: [] },
    }),
  });
  if (!res.ok) {
    throw new DiscordRestError(`Discord interaction follow-up failed (${res.status})`, res.status);
  }
}
