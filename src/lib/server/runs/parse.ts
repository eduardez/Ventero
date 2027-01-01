/**
 * File: src/lib/server/runs/parse.ts
 * Purpose: Local parser for `/ventero run pr:<value>`. Accepts PR numbers
 *          (12, #12, PR12) for the channel's configured repository, owner/repo#12,
 *          and github.com/owner/repo/pull/12 links. Rejects issues, other hosts,
 *          cross-project references and ambiguous input with a working example.
 * Backlinks: src/lib/server/runs/commands.ts, tests/run-parse.test.ts
 * Last: 2027-01-01
 */

export type PrReference =
  | { ok: true; repo: string; number: number }
  | { ok: false; reason: string; example: string };

const EXAMPLE = '/ventero run pr:12';

function validNumber(raw: string): number | null {
  if (!/^[1-9][0-9]{0,9}$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647 ? n : null;
}

export function parsePrReference(input: string, configuredRepo: string): PrReference {
  const raw = input.trim();
  const reject = (reason: string): PrReference => ({
    ok: false,
    reason: `${reason} Example: \`${EXAMPLE}\`.`,
    example: EXAMPLE,
  });
  if (!raw || raw.length > 300) return reject('PR reference is empty or too long.');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(configuredRepo)) {
    return reject('No repository is configured for this channel.');
  }

  // Local short forms: 12, #12, PR12.
  const short = /^(?:#|pr\s*)?([0-9]+)$/i.exec(raw);
  if (short && !/^\s/.test(raw)) {
    const number = validNumber(short[1]);
    if (!number) return reject('PR number is invalid.');
    return { ok: true, repo: configuredRepo, number };
  }

  // owner/repo#12
  const cross = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([0-9]+)$/.exec(raw);
  if (cross) {
    const repo = `${cross[1]}/${cross[2]}`;
    const number = validNumber(cross[3]);
    if (!number) return reject('PR number is invalid.');
    if (repo.toLowerCase() !== configuredRepo.toLowerCase()) {
      return reject(`Repository \`${repo}\` is not the repository configured for this channel.`);
    }
    return { ok: true, repo, number };
  }

  // Full GitHub PR URL, parsed locally only.
  if (/^https?:\/\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return reject('Link is not a valid URL.');
    }
    if (url.protocol !== 'https:') return reject('Only https GitHub links are accepted.');
    if (url.hostname.toLowerCase() !== 'github.com') {
      return reject('Only links on github.com are accepted.');
    }
    if (url.username || url.password) return reject('Credentials in links are not accepted.');
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length < 4 || parts[2] !== 'pull') {
      return reject('Link is not a pull request URL. Issue links are not accepted.');
    }
    const repo = `${parts[0]}/${parts[1]}`;
    const number = validNumber(parts[3]);
    if (!number) return reject('PR number is invalid.');
    if (parts.length > 4) {
      if (parts.length !== 5 || !['files', 'commits', 'checks'].includes(parts[4])) {
        return reject('Unsupported pull request link.');
      }
    }
    if (repo.toLowerCase() !== configuredRepo.toLowerCase()) {
      return reject(`Repository \`${repo}\` is not the repository configured for this channel.`);
    }
    return { ok: true, repo, number };
  }

  return reject('PR reference is ambiguous or unsupported.');
}
