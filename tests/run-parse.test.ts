/**
 * File: tests/run-parse.test.ts
 * Purpose: Pure parser proof for `/ventero run pr:<value>`: short and full
 *          examples accepted, issues/cross-repo/other-host/ambiguous rejected.
 * Backlinks: src/lib/server/runs/parse.ts
 * Last: 2027-01-01
 */

import { describe, expect, it } from 'vitest';
import { parsePrReference } from '$lib/server/runs/parse';

describe('PR reference parser', () => {
  const repo = 'example/venture-test';
  it('accepts short aliases for the channel repository', () => {
    for (const raw of ['12', '#12', 'PR12', 'pr12']) {
      expect(parsePrReference(raw, repo)).toEqual({ ok: true, repo, number: 12 });
    }
  });
  it('accepts full owner/repo and github PR URLs', () => {
    expect(parsePrReference('example/venture-test#42', repo)).toEqual({ ok: true, repo, number: 42 });
    expect(parsePrReference('https://github.com/example/venture-test/pull/42', repo)).toEqual({ ok: true, repo, number: 42 });
    expect(parsePrReference('https://github.com/example/venture-test/pull/42/files', repo)).toEqual({ ok: true, repo, number: 42 });
  });
  it('rejects issues, other repos, other hosts and ambiguity with an example', () => {
    const cases = [
      'https://github.com/example/venture-test/issues/42',
      'example/other#42',
      'https://gitlab.com/example/venture-test/pull/42',
      'http://github.com/example/venture-test/pull/42',
      'PR',
      '0',
      '-1',
      '',
      'ftp://github.com/example/venture-test/pull/1',
      'https://github.com/example/venture-test/pull/42/commits/extra',
    ];
    for (const raw of cases) {
      const parsed = parsePrReference(raw, repo);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.reason).toContain('/ventero run pr:12');
    }
  });
});
