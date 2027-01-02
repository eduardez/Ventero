/**
 * File: src/lib/server/logs/sanitize.ts
 * Purpose: Pure, best-effort sanitization of ClearML console log lines for
 *          Discord and public GitHub excerpts. Controls chars, mentions,
 *          markdown, slash triggers and token-shaped secrets. Redaction is
 *          pattern-based: unknown secret formats can still pass through.
 * Backlinks: src/lib/server/logs/fetcher.ts, src/lib/server/runs/format.ts,
 *            tests/logs-sanitize.test.ts
 */

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [redacted]'],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic [redacted]'],
  [/\bgh[pousr]_[A-Za-z0-9_]{10,}/g, '[redacted]'],
  [/\bgithub_pat_[A-Za-z0-9_]{10,}/g, '[redacted]'],
  [/\bglpat-[A-Za-z0-9_-]{10,}/g, '[redacted]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]'],
  [/\b(?:CLEARML_API_ACCESS_KEY|CLEARML_API_SECRET_KEY|DISCORD_BOT_TOKEN|GITHUB_APP_PRIVATE_KEY|DATABASE_URL)\s*[=:]\s*\S+/gi, '[redacted]'],
  [/\b(?:api[_-]?key|access[_-]?key|secret[_-]?key|secret|token|password|passwd)\s*[=:]\s*["']?[A-Za-z0-9._~+/=-]{6,}["']?/gi, '[secret redacted]'],
  [/\b(?:[a-z0-9-]+\.)+(?:internal|local|lan|corp|ts\.net)\b/gi, '[host]'],
  [/\b(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})\b/g, '[host]'],
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const [re, replacement] of SECRET_PATTERNS) out = out.replace(re, replacement);
  return out;
}

/** Strip ANSI/control chars and redact token-shaped secrets. Never throws. */
export function sanitizeLogLine(raw: string, max = 400): string {
  const clean = raw.replace(ANSI_RE, '').replace(CONTROL_RE, '').replace(/\r\n?/g, '\n');
  const redacted = redactSecrets(clean);
  const oneLine = redacted.split('\n').slice(0, 1).join('').trimEnd();
  return oneLine.length > max ? `${oneLine.slice(0, Math.max(0, max - 1))}…` : oneLine;
}

/** Discord-safe line: mentions neutralized, markdown/backticks neutralized, slash-leading neutralized. */
export function sanitizeForDiscord(raw: string, max = 400): string {
  return sanitizeLogLine(raw, max + 64)
    .replace(/<[@!&][0-9]+>/g, '[mention]')
    .replace(/@(everyone|here|&?[0-9]+)/gi, (m) => `@\u200b${m.slice(1)}`)
    .replace(/^(\s*)\//gm, '$1\u2044')
    .replace(/```/g, "'''")
    .replace(/`/g, "'")
    .replace(/([*_~>|\\])/g, '\\$1')
    .slice(0, max);
}

/** Public GitHub excerpt line: no URLs, no Discord identifiers, no untrusted mentions/markdown. */
export function sanitizeForPublic(raw: string, max = 400): string {
  return sanitizeLogLine(raw, max + 64)
    .replace(/<[@!&][0-9]+>/g, '[mention]')
    .replace(/@(everyone|here|&?[0-9]+)/gi, (m) => `@\u200b${m.slice(1)}`)
    .replace(/https?:\/\/[^\s)]+/g, '[link]')
    .replace(/^(\s*)\//gm, '$1\u2044')
    .replace(/```/g, "'''")
    .replace(/`/g, "'")
    .replace(/([*_~>|\\])/g, '\\$1')
    .slice(0, max);
}

/** Bound a batch of lines by count and total UTF-8 bytes; marks truncation. */
export function boundLines(
  lines: readonly string[],
  opts: { maxLines: number; maxBytes: number },
): { lines: string[]; truncated: boolean } {
  const out: string[] = [];
  let bytes = 0;
  let truncated = false;
  for (const line of lines) {
    if (out.length >= opts.maxLines) {
      truncated = true;
      break;
    }
    const size = Buffer.byteLength(line, 'utf8') + 1;
    if (bytes + size > opts.maxBytes) {
      truncated = true;
      break;
    }
    out.push(line);
    bytes += size;
  }
  return { lines: out, truncated };
}
