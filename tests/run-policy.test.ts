/**
 * File: tests/run-policy.test.ts
 * Purpose: Pure admission-policy proof: draft/closed PR, mismatched repo ID,
 *          fork isolation, unapproved profile/artifact and digest mismatch all
 *          block without authorizing compute; approved exact head passes.
 * Backlinks: src/lib/server/runs/policy.ts
 * Last: 2027-01-01
 */

import { describe, expect, it } from 'vitest';
import { evaluatePrPolicy } from '$lib/server/runs/policy';
import type { RunProfile, RunProjectBinding } from '$lib/server/runs/config';
import type { GitHubPr } from '$lib/server/github/client';

const sha = 'a'.repeat(40);
const pr: GitHubPr = {
  number: 12,
  state: 'open',
  draft: false,
  html_url: 'https://github.com/example/venture-test/pull/12',
  base: { sha: 'b'.repeat(40), repo: { id: '101', full_name: 'example/venture-test' } },
  head: { sha, repo: { id: '101' } },
};
const binding: RunProjectBinding = {
  id: 'maritornes',
  guildId: 'g',
  channelId: 'c',
  project: 'maritornes',
  repo: 'example/venture-test',
  repositoryId: '101',
  githubInstallationId: '55',
  approvedProfile: 'smoke',
  approvedProfileVersion: '1.0.0',
  budgetMinutes: 10,
  executionMode: 'simulation',
  allowedRoles: ['researcher'],
  maxActiveRuns: 1,
};
const profile: RunProfile = {
  name: 'smoke',
  version: '1.0.0',
  repositoryId: '101',
  githubInstallationId: '55',
  image: 'ghcr.io/example/run:1',
  imageDigest: `sha256:${'1'.repeat(64)}`,
  codeRevision: sha,
  entrypoint: 'eval.py',
  dataset: 'toy',
  evaluationContract: 'v1',
  resources: { cpu: 2, ram_gb: 4, gpu: 1 },
  maxRuntimeMinutes: 10,
  gpuClass: 'smoke',
  clearMlQueue: 'gpu-israfel',
  executionMode: 'simulation',
};

describe('PR run admission policy', () => {
  it('admits exact head with approved artifact and pinned digest', () => {
    expect(evaluatePrPolicy({ pr, binding, profile, artifact: { id: 'a1', image_digest: profile.imageDigest } })).toMatchObject({
      allowed: true,
    });
  });
  it('blocks closed or draft PRs, wrong repo ID, forks, missing profile/artifact and digest mismatch', () => {
    expect(evaluatePrPolicy({ pr: { ...pr, state: 'closed' }, binding, profile, artifact: { id: 'a', image_digest: profile.imageDigest } }).allowed).toBe(false);
    expect(evaluatePrPolicy({ pr: { ...pr, draft: true }, binding, profile, artifact: { id: 'a', image_digest: profile.imageDigest } }).allowed).toBe(false);
    expect(evaluatePrPolicy({ pr: { ...pr, base: { ...pr.base, repo: { id: '999', full_name: 'example/venture-test' } } }, binding, profile, artifact: { id: 'a', image_digest: profile.imageDigest } }).stage).toBe('repository');
    expect(evaluatePrPolicy({ pr: { ...pr, head: { ...pr.head, repo: { id: '202' } } }, binding, profile, artifact: { id: 'a', image_digest: profile.imageDigest } }).stage).toBe('repo-isolation');
    expect(evaluatePrPolicy({ pr, binding, profile: null, artifact: null }).stage).toBe('profile');
    expect(evaluatePrPolicy({ pr, binding, profile, artifact: null }).stage).toBe('artifact');
    expect(evaluatePrPolicy({ pr, binding, profile, artifact: { id: 'a', image_digest: `sha256:${'2'.repeat(64)}` } }).stage).toBe('artifact');
  });
});
