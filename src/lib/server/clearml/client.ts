/**
 * File: src/lib/server/clearml/client.ts
 * Purpose: Typed ClearML REST client — base URL and credentials from env, login
 *          token acquisition and renewal, Bearer/Basic auth, Zod-validated JSON.
 * Backlinks: consumed by src/lib/server/clearml/{workers,queues,tasks,projects,events,metrics,artifacts}.ts
 * Last: 2025-12-30
 */

import { z } from 'zod';

export class ClearMLError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
    readonly endpoint: string = '',
    readonly body: unknown = null,
    readonly taskId: string | null = null
  ) {
    super(message);
    this.name = 'ClearMLError';
  }
}

export interface ClearMLConfig {
  baseUrl: string;
  accessKey: string;
  secretKey: string;
}

/** Read ClearML config lazily so missing env fails on call, never at import. */
export function getClearMLConfig(): ClearMLConfig {
  const baseUrl = (process.env.CLEARML_API_HOST ?? '').replace(/\/+$/, '');
  const accessKey = process.env.CLEARML_API_ACCESS_KEY ?? '';
  const secretKey = process.env.CLEARML_API_SECRET_KEY ?? '';
  if (!baseUrl || !accessKey || !secretKey) {
    throw new ClearMLError(
      'ClearML is not configured (CLEARML_API_HOST, CLEARML_API_ACCESS_KEY, CLEARML_API_SECRET_KEY)'
    );
  }
  return { baseUrl, accessKey, secretKey };
}

/** Accept plain payloads or ClearML's `{ meta, data }` / `{ data }` envelope. */
export function unwrap<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess((value) => {
    if (value && typeof value === 'object' && !Array.isArray(value) && 'data' in value) {
      const keys = Object.keys(value);
      if (keys.length === 1 || (keys.length === 2 && 'meta' in value)) {
        return (value as Record<string, unknown>).data;
      }
    }
    return value;
  }, schema);
}

const tokenPayloadSchema = z.object({ exp: z.number().optional() }).loose();

function decodeJwtExpiry(token: string): number | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    const parsed = tokenPayloadSchema.safeParse(JSON.parse(json));
    if (!parsed.success || typeof parsed.data.exp !== 'number') return null;
    return parsed.data.exp * 1000;
  } catch {
    return null;
  }
}

function basicAuth(config: ClearMLConfig): string {
  return `Basic ${Buffer.from(`${config.accessKey}:${config.secretKey}`).toString('base64')}`;
}

const directTokenSchema = z.object({ token: z.string().min(1) }).loose();
const wrappedTokenSchema = z.object({ data: z.object({ token: z.string().min(1) }).loose() }).loose();

function extractToken(payload: unknown): string | null {
  const direct = directTokenSchema.safeParse(payload);
  if (direct.success) return direct.data.token;
  const wrapped = wrappedTokenSchema.safeParse(payload);
  if (wrapped.success) return wrapped.data.data.token;
  return null;
}

export interface RequestOptions {
  signal?: AbortSignal;
  /** Skip auth entirely (health probes). */
  unauthenticated?: boolean;
}

export interface ClearMLClientOptions {
  config?: ClearMLConfig;
  fetchImpl?: typeof fetch;
  /** Renew token this many ms before JWT exp; also renews on 401. */
  renewalSkewMs?: number;
}

export class ClearMLClient {
  private readonly config: ClearMLConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly renewalSkewMs: number;
  private token: string | null = null;
  private tokenExpiresAt: number | null = null;
  private loginPromise: Promise<string> | null = null;

  constructor(options: ClearMLClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.config = options.config ?? getClearMLConfig();
    this.renewalSkewMs = options.renewalSkewMs ?? 60_000;
  }

  get baseUrl(): string {
    return this.config.baseUrl;
  }

  private tokenValid(): boolean {
    if (!this.token) return false;
    if (this.tokenExpiresAt === null) return true;
    return Date.now() + this.renewalSkewMs < this.tokenExpiresAt;
  }

  private async login(): Promise<string> {
    if (this.loginPromise) return this.loginPromise;
    this.loginPromise = (async (): Promise<string> => {
      const response = await this.fetchImpl(`${this.config.baseUrl}/auth.login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: basicAuth(this.config),
        },
        body: JSON.stringify({
          access_key: this.config.accessKey,
          secret_key: this.config.secretKey,
        }),
      });
      if (!response.ok) {
        const body = await response.text().catch(() => '');
        throw new ClearMLError(
          `ClearML auth.login failed with status ${response.status}`,
          response.status,
          'auth.login',
          body
        );
      }
      const token = extractToken(await response.json().catch(() => null));
      if (token === null) {
        throw new ClearMLError('ClearML auth.login returned no token', response.status, 'auth.login');
      }
      this.token = token;
      this.tokenExpiresAt = decodeJwtExpiry(token);
      return token;
    })().finally(() => {
      this.loginPromise = null;
    });
    return this.loginPromise;
  }

  private async authHeader(): Promise<string> {
    if (this.tokenValid()) return `Bearer ${this.token}`;
    try {
      return `Bearer ${await this.login()}`;
    } catch (err) {
      // Some deployments only accept HTTP Basic on API endpoints.
      if (err instanceof ClearMLError && err.status === 404) return basicAuth(this.config);
      throw err;
    }
  }

  invalidateToken(): void {
    this.token = null;
    this.tokenExpiresAt = null;
  }

  /** POST a ClearML endpoint and validate its JSON payload against `schema`. */
  async request<T extends z.ZodTypeAny>(
    endpoint: string,
    body: unknown,
    schema: T,
    options: RequestOptions = {}
  ): Promise<z.infer<T>> {
    const url = `${this.config.baseUrl}/${endpoint.replace(/^\/+/, '')}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };
      if (!options.unauthenticated) headers.Authorization = await this.authHeader();

      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body ?? {}),
        signal: options.signal,
      });

      if (response.status === 401 && !options.unauthenticated && attempt === 0) {
        this.invalidateToken();
        continue;
      }

      const text = await response.text();
      if (!response.ok) {
        throw new ClearMLError(
          `ClearML ${endpoint} failed with status ${response.status}`,
          response.status,
          endpoint,
          text
        );
      }

      let json: unknown;
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        throw new ClearMLError(`ClearML ${endpoint} returned invalid JSON`, response.status, endpoint, text);
      }

      const parsed = schema.safeParse(json);
      if (!parsed.success) {
        throw new ClearMLError(
          `ClearML ${endpoint} response validation failed: ${parsed.error.message}`,
          response.status,
          endpoint,
          json
        );
      }
      return parsed.data;
    }
    throw new ClearMLError(`ClearML ${endpoint} rejected credentials`, 401, endpoint);
  }

  /** POST an endpoint that returns plain text (e.g. console logs). */
  async requestText(endpoint: string, body: unknown, options: RequestOptions = {}): Promise<string> {
    const url = `${this.config.baseUrl}/${endpoint.replace(/^\/+/, '')}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (!options.unauthenticated) headers.Authorization = await this.authHeader();

      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body ?? {}),
        signal: options.signal,
      });

      if (response.status === 401 && !options.unauthenticated && attempt === 0) {
        this.invalidateToken();
        continue;
      }
      const text = await response.text();
      if (!response.ok) {
        throw new ClearMLError(
          `ClearML ${endpoint} failed with status ${response.status}`,
          response.status,
          endpoint,
          text
        );
      }
      return text;
    }
    throw new ClearMLError(`ClearML ${endpoint} rejected credentials`, 401, endpoint);
  }
}

let sharedClient: ClearMLClient | null = null;
let sharedClientKey = '';
let resolvedOverride: ClearMLConfig | null = null;

/**
 * Process-wide client, rebuilt when connection config changes so an
 * Integrations edit hot-reloads without restart. `override` (DB config +
 * encrypted secrets) is preferred over env; the runtime resolver refreshes it.
 */
export function getClearMLClient(override?: ClearMLConfig): ClearMLClient {
  const cfg = override ?? resolvedOverride ?? getClearMLConfig();
  const key = `${cfg.baseUrl}|${cfg.accessKey.length}|${cfg.secretKey.length}`;
  if (!sharedClient || sharedClientKey !== key) {
    sharedClient = new ClearMLClient({ config: cfg });
    sharedClientKey = key;
  }
  return sharedClient;
}

/** Refresh the DB-backed connection override (called by runtime resolver). */
export function setResolvedClearMlConfig(cfg: ClearMLConfig | null): void {
  resolvedOverride = cfg;
}
