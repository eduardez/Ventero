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
