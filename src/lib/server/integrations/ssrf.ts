/**
 * File: src/lib/server/integrations/ssrf.ts
 * Purpose: SSRF guard for integration-configurable URLs. Only http/https;
 *          every resolved address must be public. Private/loopback/link-local
 *          ranges are allowed only when APP_ENV=development or the explicit
 *          VENTERO_ALLOW_PRIVATE_INTEGRATION_HOSTS=true opt-in is set (lab
 *          clusters). Redirects are followed manually and re-validated per hop.
 * Backlinks: src/lib/server/integrations/{store,service}.ts
 */

import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export class IntegrationUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntegrationUrlError';
  }
}

export type LookupIp = (hostname: string) => Promise<string[]>;

function ipv4Bytes(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const bytes = parts.map((p) => Number.parseInt(p, 10));
  if (bytes.some((b) => !Number.isInteger(b) || b < 0 || b > 255)) return null;
  return bytes;
}

function isPrivateIpv4(ip: string): boolean {
  const b = ipv4Bytes(ip);
  if (!b) return true;
  const [a, x] = b;
  if (a === 0) return true; // unspecified
  if (a === 10) return true; // private
  if (a === 127) return true; // loopback
  if (a === 169 && x === 254) return true; // link-local / metadata
  if (a === 172 && x >= 16 && x <= 31) return true; // private
  if (a === 192 && x === 168) return true; // private
  if (a === 100 && x >= 64 && x <= 127) return true; // CGNAT
  if (a === 192 && x === 0) return true; // IETF protocol assignments
  if (a >= 224) return true; // multicast / reserved / broadcast
  return false;
}

function ipv6Bytes(ip: string): number[] | null {
  let addr = ip.toLowerCase();
  if (addr.startsWith('[') && addr.endsWith(']')) addr = addr.slice(1, -1);
  const zone = addr.indexOf('%');
  if (zone >= 0) addr = addr.slice(0, zone);
  // IPv4-mapped form ::ffff:127.0.0.1
  const mapped = /::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(addr);
  let v4: number[] | null = null;
  if (mapped) {
    v4 = ipv4Bytes(mapped[1]);
    addr = addr.slice(0, addr.length - mapped[1].length) + '0.0.0.0';
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const total = left.length + right.length;
  if (halves.length === 1 && total !== 8) return null;
  if (halves.length === 2 && total > 7) return null;
  const groups = [...left, ...Array(8 - total).fill('0'), ...right].map((g) => {
    if (g.includes('.')) return 0;
    const n = Number.parseInt(g, 16);
    return Number.isInteger(n) && n >= 0 && n <= 0xffff ? n : Number.NaN;
  });
  if (groups.some((n) => Number.isNaN(n))) return null;
  if (v4) {
    groups[6] = (v4[0] << 8) | v4[1];
    groups[7] = (v4[2] << 8) | v4[3];
  }
  return groups;
}

function isPrivateIpv6(ip: string): boolean {
  const groups = ipv6Bytes(ip);
  if (!groups) return true;
  const first = groups[0];
  const allZeroPrefix = groups.slice(0, 5).every((g) => g === 0);
  // ::1 loopback; :: unspecified
  if (allZeroPrefix && groups[5] === 0 && groups[6] === 0 && (groups[7] === 1 || groups[7] === 0)) return true;
  if ((first & 0xfe00) === 0xfc00) return true; // unique-local fc00::/7
  if ((first & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((first & 0xff00) === 0xff00) return true; // multicast
  // IPv4-mapped ::ffff:a.b.c.d
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const b0 = groups[6] >> 8;
    const b1 = groups[6] & 0xff;
    const b2 = groups[7] >> 8;
    const b3 = groups[7] & 0xff;
    return isPrivateIpv4(`${b0}.${b1}.${b2}.${b3}`);
  }
  return false;
}

export function isPrivateIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return isPrivateIpv4(ip);
  if (family === 6) return isPrivateIpv6(ip);
  return true;
}

export function privateHostsAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  if ((env.APP_ENV ?? '').trim() === 'development') return true;
  const flag = (env.VENTERO_ALLOW_PRIVATE_INTEGRATION_HOSTS ?? '').trim().toLowerCase();
  return flag === 'true' || flag === '1' || flag === 'yes' || flag === 'on';
}

export const defaultLookupIp: LookupIp = async (hostname: string) => {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results.map((r) => r.address);
};

export interface UrlCheckOptions {
  env?: NodeJS.ProcessEnv;
  lookupImpl?: LookupIp;
}

/** Validate an integration-configurable URL (scheme + host + resolved IPs). */
export async function assertIntegrationUrlAllowed(raw: string, options: UrlCheckOptions = {}): Promise<URL> {
  const env = options.env ?? process.env;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new IntegrationUrlError('URL is not valid');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new IntegrationUrlError('URL scheme must be http or https');
  }
  if (url.username || url.password) {
    throw new IntegrationUrlError('URL must not embed credentials');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (!hostname) throw new IntegrationUrlError('URL host is required');
  if (privateHostsAllowed(env)) return url;

  const literalFamily = isIP(hostname);
  let addresses: string[];
  if (literalFamily) {
    addresses = [hostname];
  } else {
    try {
      addresses = await (options.lookupImpl ?? defaultLookupIp)(hostname);
    } catch {
      throw new IntegrationUrlError(`URL host ${hostname} could not be resolved`);
    }
  }
  if (addresses.length === 0) throw new IntegrationUrlError(`URL host ${hostname} resolved to no addresses`);
  for (const address of addresses) {
    if (isPrivateIp(address)) {
      throw new IntegrationUrlError(
        `URL host ${hostname} resolves to private or loopback address; private integration hosts require APP_ENV=development or VENTERO_ALLOW_PRIVATE_INTEGRATION_HOSTS=true`,
      );
    }
  }
  return url;
}

export interface GuardedFetchOptions extends UrlCheckOptions {
  maxRedirects?: number;
}

/**
 * Fetch with SSRF validation at request time and on every redirect hop.
 * Redirects are never delegated to the runtime fetch (redirect: 'manual').
 */
export async function fetchGuarded(
  rawUrl: string,
  init: RequestInit = {},
  options: GuardedFetchOptions = {},
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const maxRedirects = options.maxRedirects ?? 3;
  let current = await assertIntegrationUrlAllowed(rawUrl, options);
  let requestInit: RequestInit = { ...init, redirect: 'manual' };
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const res = await fetchImpl(current.toString(), requestInit);
    if (res.status < 300 || res.status >= 400) return res;
    const location = res.headers.get('location');
    if (!location) return res;
    if (hop === maxRedirects) {
      throw new IntegrationUrlError('too many redirects');
    }
    const next = new URL(location, current).toString();
    current = await assertIntegrationUrlAllowed(next, options);
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && (init.method ?? 'GET').toUpperCase() === 'POST')) {
      requestInit = { ...requestInit, method: 'GET', body: undefined };
    }
  }
  throw new IntegrationUrlError('redirect loop');
}
