/**
 * File: src/lib/server/github/client.ts
 * Purpose: Minimal GitHub App REST client for PR resolution and PR conversation
 *          comments. Installation tokens are short-lived and cached in memory.
 *          Every request is pinned to GITHUB_API_HOST (no caller-supplied host);
 *          tests inject fetchImpl, production never hardcodes tokens.
 * Backlinks: src/lib/server/runs/policy.ts, src/lib/server/runs/delivery.ts,
 *            src/lib/server/runs/service.ts, docs/discord/github-clearml.md
 * Last: 2027-01-01
 */

import { createSign } from 'node:crypto';
import { z } from 'zod';

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
    readonly permanent = false,
  ) {
    super(message);
    this.name = 'GitHubError';
  }
}

export const githubPrSchema = z
  .object({
    number: z.number().int().positive(),
    state: z.string(),
    draft: z.boolean().optional(),
    html_url: z.string().url(),
    base: z
      .object({
        sha: z.string().regex(/^[0-9a-f]{40}$/),
        repo: z.object({ id: z.union([z.number().int(), z.string()]).transform(String), full_name: z.string() }).loose(),
      })
      .loose(),
    head: z
      .object({
        sha: z.string().regex(/^[0-9a-f]{40}$/),
        repo: z.object({ id: z.union([z.number().int(), z.string()]).transform(String) }).loose(),
      })
      .loose(),
  })
  .loose();
export type GitHubPr = z.infer<typeof githubPrSchema>;

const commentSchema = z
  .object({
    id: z.union([z.number().int(), z.string()]).transform(String),
    body: z.string().optional(),
    user: z.object({ type: z.string().optional() }).loose().optional(),
  })
  .loose();
const commentListSchema = z.array(commentSchema);

export interface GitHubConfig {
  appId: string;
  privateKeyPem: string;
  installationId: string;
  apiHost: string;
}

export function getGitHubConfig(env: NodeJS.ProcessEnv = process.env): GitHubConfig {
  const appId = (env.GITHUB_APP_ID ?? '').trim();
  const keyPath = (env.GITHUB_APP_PRIVATE_KEY_PATH ?? '').trim();
  const installationId = (env.GITHUB_APP_INSTALLATION_ID ?? '').trim();
  const apiHost = ((env.GITHUB_API_HOST ?? '').trim() || 'https://api.github.com').replace(/\/+$/, '');
  if (!appId || !keyPath || !installationId) {
    throw new GitHubError('GitHub App is not configured (GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY_PATH, GITHUB_APP_INSTALLATION_ID)', null, true);
  }
  let parsed: URL;
  try {
    parsed = new URL(apiHost);
  } catch {
    throw new GitHubError('GITHUB_API_HOST must be a valid URL', null, true);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new GitHubError('GITHUB_API_HOST must be http(s)', null, true);
  }
  return { appId, privateKeyPem: keyPath, installationId, apiHost };
}

/** Create an RS256 GitHub App JWT (9 minute max; iat skew 60 s). */
export function signAppJwt(appId: string, privateKeyPem: string, nowMs = Date.now()): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const iat = Math.floor(nowMs / 1000) - 60;
  const exp = iat + 540;
  const payload = Buffer.from(JSON.stringify({ iat, exp, iss: appId })).toString('base64url');
  const unsigned = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  const signature = signer.sign(privateKeyPem).toString('base64url');
  return `${unsigned}.${signature}`;
}

interface GitHubRequestOptions {
  method?: string;
  body?: unknown;
  fetchImpl?: typeof fetch;
  retries?: number;
}

export class GitHubClient {
  private token: { value: string; expiresAt: number } | null = null;

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  private async installationToken(cfg: GitHubConfig): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const { readFile } = await import('node:fs/promises');
    const pem = await readFile(cfg.privateKeyPem, 'utf8');
    const jwt = signAppJwt(cfg.appId, pem);
    const res = await this.fetchImpl(`${cfg.apiHost}/app/installations/${cfg.installationId}/access_tokens`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (!res.ok) {
      const permanent = res.status === 401 || res.status === 403 || res.status === 404;
      throw new GitHubError(`GitHub installation token failed (${res.status})`, res.status, permanent);
    }
    const body = (await res.json()) as { token?: string; expires_at?: string };
    if (!body.token) throw new GitHubError('GitHub installation token missing');
    const expiresAt = Date.parse(body.expires_at ?? '') || Date.now() + 50 * 60_000;
    this.token = { value: body.token, expiresAt };
    return body.token;
  }

  private async request<T>(
    cfg: GitHubConfig,
    path: string,
    schema: z.ZodType<T>,
    options: GitHubRequestOptions = {},
  ): Promise<T> {
    const fetchImpl = options.fetchImpl ?? this.fetchImpl;
    const token = await this.installationToken(cfg);
    const maxRetries = options.retries ?? 2;
    for (let attempt = 0; ; attempt += 1) {
      const res = await fetchImpl(`${cfg.apiHost}${path}`, {
        method: options.method ?? 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
      if (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) {
        if (attempt < maxRetries) {
          const retryAfterRaw = res.headers.get('retry-after');
          const retryAfter = Number(retryAfterRaw);
          const waitMs = Number.isFinite(retryAfter) && retryAfter >= 0 ? Math.min(5, retryAfter) * 1000 : 250 * (attempt + 1);
          const { promise, resolve } = Promise.withResolvers<void>();
          setTimeout(resolve, waitMs);
          await promise;
          continue;
        }
        throw new GitHubError(`GitHub rate limited or unavailable (${res.status})`, res.status, false);
      }
      if (!res.ok) {
        const permanent = res.status === 400 || res.status === 403 || res.status === 404 || res.status === 422;
        throw new GitHubError(`GitHub request failed (${res.status})`, res.status, permanent);
      }
      const json = await res.json();
      return schema.parse(json);
    }
  }

  async getPull(cfg: GitHubConfig, repoFullName: string, number: number, fetchImpl?: typeof fetch): Promise<GitHubPr> {
    const path = `/repos/${repoFullName}/pulls/${number}`;
    return this.request(cfg, path, githubPrSchema, { fetchImpl });
  }

  async createComment(cfg: GitHubConfig, repoFullName: string, number: number, body: string, fetchImpl?: typeof fetch): Promise<string> {
    const path = `/repos/${repoFullName}/issues/${number}/comments`;
    // A lost response may have created the comment. Only the outbox can
    // retry safely, after checking the PR for its marker again.
    const parsed = await this.request(cfg, path, commentSchema, { method: 'POST', body: { body }, fetchImpl, retries: 0 });
    return parsed.id;
  }

  async updateComment(cfg: GitHubConfig, repoFullName: string, commentId: string, body: string, fetchImpl?: typeof fetch): Promise<void> {
    const path = `/repos/${repoFullName}/issues/comments/${commentId}`;
    await this.request(cfg, path, commentSchema, { method: 'PATCH', body: { body }, fetchImpl });
  }

  /**
   * Fetch a single file from the repository at an exact commit SHA via the
   * contents API. Returns null on 404 (file absent); other failures throw.
   */
  async getFileAtRef(
    cfg: GitHubConfig,
    repoFullName: string,
    path: string,
    ref: string,
    fetchImpl?: typeof fetch,
  ): Promise<{ content: string; sha: string } | null> {
    const cleanPath = path.replace(/^\/+/, '');
    const encoded = cleanPath.split('/').map(encodeURIComponent).join('/');
    const githubPath = `/repos/${repoFullName}/contents/${encoded}?ref=${encodeURIComponent(ref)}`;
    try {
      const body = await this.request(
        cfg,
        githubPath,
        z.object({ content: z.string(), encoding: z.string().optional(), sha: z.string() }).loose(),
        { fetchImpl },
      );
      const content =
        body.encoding === 'base64' || body.encoding === undefined
          ? Buffer.from(body.content.replace(/\n/g, ''), 'base64').toString('utf8')
          : body.content;
      return { content, sha: body.sha };
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) return null;
      throw e;
    }
  }

  /** App JWT identity (GET /app) — connectivity/identity check. */
  async getApp(cfg: GitHubConfig, fetchImpl?: typeof fetch): Promise<{ id: number; slug?: string; name?: string }> {
    const { readFile } = await import('node:fs/promises');
    const pem = await readFile(cfg.privateKeyPem, 'utf8');
    const jwt = signAppJwt(cfg.appId, pem);
    const res = await (fetchImpl ?? this.fetchImpl)(`${cfg.apiHost}/app`, {
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (!res.ok) throw new GitHubError(`GitHub app lookup failed (${res.status})`, res.status);
    const body = (await res.json()) as { id: number; slug?: string; name?: string };
    return body;
  }

  /** Installation status for configured installation id. */
  async getInstallation(
    cfg: GitHubConfig,
    fetchImpl?: typeof fetch,
  ): Promise<{ id: number; account?: { login?: string } }> {
    const { readFile } = await import('node:fs/promises');
    const pem = await readFile(cfg.privateKeyPem, 'utf8');
    const jwt = signAppJwt(cfg.appId, pem);
    const res = await (fetchImpl ?? this.fetchImpl)(`${cfg.apiHost}/app/installations/${cfg.installationId}`, {
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (!res.ok) throw new GitHubError(`GitHub installation lookup failed (${res.status})`, res.status);
    return (await res.json()) as { id: number; account?: { login?: string } };
  }

  /** List all installations for this App (discovery). */
  async listInstallations(
    cfg: GitHubConfig,
    fetchImpl?: typeof fetch,
  ): Promise<Array<{ id: number; account?: { login?: string } }>> {
    const { readFile } = await import('node:fs/promises');
    const pem = await readFile(cfg.privateKeyPem, 'utf8');
    const jwt = signAppJwt(cfg.appId, pem);
    const res = await (fetchImpl ?? this.fetchImpl)(`${cfg.apiHost}/app/installations?per_page=100`, {
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (!res.ok) throw new GitHubError(`GitHub installations lookup failed (${res.status})`, res.status);
    return (await res.json()) as Array<{ id: number; account?: { login?: string } }>;
  }

  /** Repos authorized for an installation (installation token). */
  async listInstallationRepositories(
    cfg: GitHubConfig,
    installationId: string,
    fetchImpl?: typeof fetch,
  ): Promise<Array<{ id: string; full_name: string }>> {
    const token = await this.installationToken({ ...cfg, installationId });
    const res = await (fetchImpl ?? this.fetchImpl)(
      `${cfg.apiHost}/installation/repositories?per_page=100`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      },
    );
    if (!res.ok) throw new GitHubError(`GitHub installation repositories failed (${res.status})`, res.status);
    const body = (await res.json()) as { repositories?: Array<{ id: number | string; full_name: string }> };
    return (body.repositories ?? []).map((r) => ({ id: String(r.id), full_name: r.full_name }));
  }

  async listComments(cfg: GitHubConfig, repoFullName: string, number: number, fetchImpl?: typeof fetch): Promise<Array<{ id: string; body: string; isBot: boolean }>> {
    const comments: Array<{ id: string; body: string; isBot: boolean }> = [];
    for (let page = 1; ; page++) {
      const path = `/repos/${repoFullName}/issues/${number}/comments?per_page=100&page=${page}`;
      const rows = await this.request(cfg, path, commentListSchema, { fetchImpl });
      for (const row of rows) comments.push({ id: row.id, body: row.body ?? '', isBot: row.user?.type === 'Bot' });
      if (rows.length < 100) return comments;
    }
  }
}

let sharedGitHubClient: GitHubClient | null = null;
export function getGitHubClient(): GitHubClient {
  if (!sharedGitHubClient) sharedGitHubClient = new GitHubClient();
  return sharedGitHubClient;
}
