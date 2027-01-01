/**
 * File: src/lib/server/runs/policy.ts
 * Purpose: Pure admission policy for PR runs plus trusted artifact lookup.
 *          A PR being open is not authorization for compute: repository ID,
 *          head repository, non-fork, approved profile and build provenance
 *          binding the exact head SHA to the executable artifact must all pass.
 * Backlinks: src/lib/server/runs/service.ts, tests/runs-policy.test.ts
 * Last: 2027-01-01
 */

import { createHash } from 'node:crypto';
import { and, desc, eq, isNull, isNotNull } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { runArtifacts } from '$lib/db/schema';
import type { GitHubPr } from '$lib/server/github/client';
import type { RunProfile, RunProjectBinding } from './config';

export interface PolicyDecision {
  allowed: boolean;
  stage: string;
  reason: string | null;
  remediation: string | null;
}

export interface ApprovedArtifact {
  id: string;
  image_digest: string;
  entrypoint: string;
  commit_sha: string;
}

export interface PolicyInput {
  pr: GitHubPr;
  binding: RunProjectBinding;
  profile: RunProfile | null;
  artifact: ApprovedArtifact | null;
}

export function evaluatePrPolicy(input: PolicyInput): PolicyDecision {
  const { pr, binding, profile, artifact } = input;
  if (pr.state.toLowerCase() !== 'open') {
    return {
      allowed: false,
      stage: 'pr',
      reason: 'Pull request is not open.',
      remediation: 'Open the pull request and run the command again.',
    };
  }
  if (pr.draft) {
    return {
      allowed: false,
      stage: 'pr',
      reason: 'Pull request is a draft.',
      remediation: 'Mark the pull request ready for review and run the command again.',
    };
  }
  if (pr.base.repo.full_name.toLowerCase() !== binding.repo.toLowerCase()) {
    return {
      allowed: false,
      stage: 'repository',
      reason: 'Pull request base repository does not match this channel project.',
      remediation: 'Use the project channel configured for that repository.',
    };
  }
  if (String(pr.base.repo.id) !== binding.repositoryId) {
    return {
      allowed: false,
      stage: 'repository',
      reason: 'Pull request repository ID does not match the approved repository.',
      remediation: 'Ask an operator to review the repository configuration.',
    };
  }
  if (pr.head.repo && String(pr.head.repo.id) !== binding.repositoryId) {
    return {
      allowed: false,
      stage: 'repo-isolation',
      reason: 'Pull request comes from a fork.',
      remediation: 'Fork commits wait for review in isolation; request approval for an isolated artifact.',
    };
  }
  if (!profile) {
    return {
      allowed: false,
      stage: 'profile',
      reason: 'No approved profile matches this project and repository.',
      remediation: 'Ask an operator to configure the approved profile version for this project.',
    };
  }
  if (!artifact) {
    return {
      allowed: false,
      stage: 'artifact',
      reason: `Image for commit ${pr.head.sha.slice(0, 7)} has not passed trusted build review.`,
      remediation: `Request approval for the executable artifact built from ${pr.head.sha.slice(0, 7)}. No GPU allocated.`,
    };
  }
  if (artifact.commit_sha !== pr.head.sha) {
    return {
      allowed: false,
      stage: 'artifact',
      reason: 'Approved artifact was built from a different commit than the pull request head.',
      remediation: 'Build and request approval for the exact PR head SHA.',
    };
  }
  if (artifact.image_digest !== profile.imageDigest) {
    return {
      allowed: false,
      stage: 'artifact',
      reason: 'Approved artifact digest does not match the profile pinned image digest.',
      remediation: 'Rebuild against the reviewed image digest and request review.',
    };
  }
  if (artifact.entrypoint !== profile.entrypoint) {
    return {
      allowed: false,
      stage: 'artifact',
      reason: 'Approved artifact entrypoint does not match the profile approved entrypoint.',
      remediation: 'Approve the artifact with the reviewed entrypoint and request review.',
    };
  }
  return { allowed: true, stage: 'admitted', reason: null, remediation: null };
}

export async function findApprovedArtifact(
  profile: RunProfile,
  repositoryId: string,
  commitSha: string,
): Promise<ApprovedArtifact | null> {
  const rows = await db
    .select({
      id: runArtifacts.id,
      image_digest: runArtifacts.image_digest,
      commit_sha: runArtifacts.commit_sha,
      provenance: runArtifacts.provenance,
    })
    .from(runArtifacts)
    .where(
      and(
        eq(runArtifacts.profile_name, profile.name),
        eq(runArtifacts.profile_version, profile.version),
        eq(runArtifacts.repository_id, repositoryId),
        eq(runArtifacts.commit_sha, commitSha),
        isNotNull(runArtifacts.approved_at),
        isNull(runArtifacts.revoked_at),
      ),
    )
    .orderBy(desc(runArtifacts.approved_at))
    .limit(5);
  for (const row of rows) {
    if (!row.provenance || typeof row.provenance !== 'object') continue;
    const prov = row.provenance as Record<string, unknown>;
    if (
      prov.build_commit_sha === commitSha &&
      typeof prov.image_digest === 'string' &&
      prov.image_digest === row.image_digest &&
      typeof prov.entrypoint === 'string' &&
      prov.entrypoint === profile.entrypoint
    ) {
      return {
        id: row.id,
        image_digest: row.image_digest,
        entrypoint: prov.entrypoint,
        commit_sha: row.commit_sha,
      };
    }
  }
  return null;
}

/** Normalized profile/input digest used for duplicate-run uniqueness. */
export function runProfileDigest(profile: RunProfile): string {
  const canonical = JSON.stringify({
    name: profile.name,
    version: profile.version,
    image: profile.image,
    image_digest: profile.imageDigest,
    code_revision: profile.codeRevision,
    entrypoint: profile.entrypoint,
    dataset: profile.dataset,
    evaluation_contract: profile.evaluationContract,
    resources: profile.resources,
    max_runtime_minutes: profile.maxRuntimeMinutes,
    gpu_class: profile.gpuClass,
    clear_ml_queue: profile.clearMlQueue,
    execution_mode: profile.executionMode,
  });
  return createHash('sha256').update(canonical).digest('hex');
}
