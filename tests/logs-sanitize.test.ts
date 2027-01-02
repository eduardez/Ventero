/**
 * File: tests/logs-sanitize.test.ts
 * Purpose: Pure proof for best-effort log sanitization: ANSI/control strips,
 *          mention neutralization, slash/markdown neutralization, token-shaped
 *          secret redaction, URL/host redaction on public excerpts and bounds.
 * Backlinks: src/lib/server/logs/sanitize.ts
 */

import { describe, expect, it } from 'vitest';
import {
  boundLines,
  redactSecrets,
  sanitizeForDiscord,
  sanitizeForPublic,
  sanitizeLogLine,
} from '$lib/server/logs/sanitize';

describe('log sanitizer', () => {
  it('strips ANSI escapes and control characters but keeps text', () => {
    expect(sanitizeLogLine('\u001b[31merror\u001b[0m\u0007 done')).toBe('error done');
    expect(sanitizeLogLine('line one\r\nline two')).toBe('line one');
  });

  it('neutralizes mentions, slash triggers and markdown for Discord', () => {
    const out = sanitizeForDiscord('/shutdown @everyone @here <@123> **bold** `code`');
    expect(out).not.toMatch(/@everyone|@here|<@123>/);
    expect(out).toContain('@\u200beveryone');
    expect(out).toContain('[mention]');
    expect(out.startsWith('\u2044')).toBe(true);
    expect(out).toContain('\\*\\*bold\\*\\*');
    expect(out).not.toContain('`');
  });

  it('redacts token-shaped secrets', () => {
    const cases: Array<[string, string]> = [
      ['Authorization: Bearer abcdef123456', 'Bearer [redacted]'],
      ['token ghp_abcdefghijklmnop1234', '[redacted]'],
      ['glpat-abcdefghij1234', '[redacted]'],
      ['AKIAABCDEFGHIJKLMNOP', '[redacted]'],
      ['CLEARML_API_SECRET_KEY=supersecret', '[redacted]'],
      ['api_key=sk-live-123456', '[secret redacted]'],
      ['password: hunter2hunter2', '[secret redacted]'],
      ['connect 10.0.0.5:8080', '[host]:8080'],
      ['agent.maritornes.ts.net', '[host]'],
    ];
    for (const [input, expected] of cases) {
      expect(redactSecrets(input), input).toContain(expected);
    }
  });

  it('public excerpt also strips URLs and identifiers', () => {
    const out = sanitizeForPublic('see https://internal.example/x and <@42> @here /help');
    expect(out).not.toContain('http');
    expect(out).not.toContain('<@42>');
    expect(out).toContain('[link]');
    expect(out).toContain('@\u200bhere');
  });

  it('bounds lines by count and bytes and flags truncation', () => {
    const many = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    const byCount = boundLines(many, { maxLines: 25, maxBytes: 10_000 });
    expect(byCount.lines).toHaveLength(25);
    expect(byCount.truncated).toBe(true);
    const byBytes = boundLines(['aaaa', 'bbbb', 'cccc'], { maxLines: 10, maxBytes: 10 });
    expect(byBytes.lines).toEqual(['aaaa', 'bbbb']);
    expect(byBytes.truncated).toBe(true);
  });
});
