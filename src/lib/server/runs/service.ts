/**
 * File: src/lib/server/runs/service.ts
 * Purpose: Admission, dispatch, cancellation and rerun orchestration for
 *          `/ventero run pr:<ref>`. Verifies current membership, project rights,
 *          PR state, approved profile and artifact provenance before dispatch;
 *          persists the run and its outbox events atomically; enforces one
 *          active run per repository+PR+SHA+profile+mode via a unique key.
 * Backlinks: src/lib/server/discord/interactions.ts,
 *            src/lib/server/discord/run-commands.ts,
 *            src/lib/server/runs/{policy,store,delivery,format}.ts,
 *            src/lib/server/github/client.ts, src/lib/server/jobs/service.ts
 * Last: 2027-01-01
 */

import { and, desc, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { runs, jobs, jobAttempts, metricEvents, runDispatchIntents } from '$lib/db/schema';
import {
  loadRunProfiles,
  matchRunProject,
  profileForBinding,
  type RunProfile,
  type RunProjectBinding,
} from './config';
import { evaluatePrPolicy, findApprovedArtifact, runProfileDigest } from './policy';
import { appendRunEvent, isTerminalRun, recordRunEvent } from './store';
import { nextRunDisplayId } from './identity';
import { getGitHubClient, getGitHubConfig, type GitHubPr } from '$lib/server/github/client';
import { admitJob } from '$lib/server/jobs/admission';
import {
  approveJob,
  dispatchJob,
  preflightDispatch,
  transitionJob,
  type JobRow,
} from '$lib/server/jobs/service';
import { parseManifest, RUNTIME_CATALOG } from '$lib/server/jobs/manifest';
import { QUEUE_MANIFEST_PATH, parseQueueManifestYaml, type QueueManifest } from '$lib/schemas/queue-manifest';
import { authorizeQueueSelection } from '$lib/server/queues/catalog';
import { clearmlTransitionPath, getTask, listTasks, mapClearMlTaskStatus, stopTask } from '$lib/server/clearml/tasks';
import { getClearMLClient, getClearMLConfig } from '$lib/server/clearml/client';
import { readValidatedTaskMetrics } from '$lib/server/clearml/metrics';
import { syncRunLogs } from '$lib/server/logs/sync';
import { gpuEvidenceForTask } from './gpu';
import { executionMode, simulationEnabled } from '$lib/server/execution/mode';
import { registerSimulationHook, scheduleSimulation } from '$lib/server/simulation';
import { recordAudit } from '$lib/server/audit/record';

import { discordBotConfig, resolveEntitlements } from '$lib/server/discord/config';
import { fetchGuildMember } from '$lib/server/discord/rest';
import type { JobState, Role } from '$lib/schemas/domain';
import { resolveClearMlConnection, resolveClearMlTargets, runtimeDiscordConfig } from '$lib/server/integrations/runtime';

/**
 * Hold a run whose ClearML dispatch outcome is unknown: keep the active_key,
 * mark WAITING_REVIEW/ambiguous and block the job until an operator confirms
 * no remote task exists. Never re-enqueues and never marks the run terminal.
 */
export async function holdAmbiguousDispatch(params: {
  runId: string;
  jobId: string | null;
  marker: string;
  reason: string;
}): Promise<typeof runs.$inferSelect> {
  const { held } = await db.transaction(async (tx) => {
    const [current] = await tx.select().from(runs).where(eq(runs.id, params.runId)).limit(1).for('update');
    if (!current) throw new Error(`run ${params.runId} missing`);
    if (current.terminal_at) return { held: current };
    const already =
      current.dispatch_state === 'ambiguous' &&
      current.admission_state === 'WAITING_REVIEW' &&
      current.attempt_marker === params.marker;
    if (already) return { held: current };
    const [updated] = await tx
      .update(runs)
      .set({
        dispatch_state: 'ambiguous',
        admission_state: 'WAITING_REVIEW',
        reason: `ClearML dispatch unconfirmed (${params.reason}); held for marker reconciliation. No blind retry.`,
        attempt_marker: params.marker,
        updated_at: new Date(),
      })
      .where(eq(runs.id, params.runId))
      .returning();
    await appendRunEvent(tx, {
      run_id: params.runId,
      kind: 'run.dispatch_ambiguous',
      detail: { reason: params.reason, marker: params.marker },
    });
    return { held: updated };
  });
  if (params.jobId) {
    const [job] = await db.select().from(jobs).where(eq(jobs.id, params.jobId)).limit(1);
    if (job && ['APPROVED', 'WAITING_FOR_RESOURCES'].includes(job.state)) {
      let row = job as JobRow;
      if (row.state === 'APPROVED') {
        row = await transitionJob(row, 'WAITING_FOR_RESOURCES', {
          actor: 'scheduler',
          eventType: 'run.dispatch_ambiguous',
          detail: { marker: params.marker },
        }).catch(() => row);
      }
      if (row.state === 'WAITING_FOR_RESOURCES') {
        await transitionJob(row, 'BLOCKED', {
          actor: 'scheduler',
          eventType: 'run.dispatch_ambiguous',
          detail: { marker: params.marker },
        }).catch(() => undefined);
      }
    }
  }
  return held;
}

export interface RunActor {
  userId: string;
  roles: Role[];
  guildId: string;
  channelId: string;
}

export interface RunDeps {
  fetchImpl?: typeof fetch;
  githubFetchImpl?: typeof fetch;
}

export interface RunOutcome {
  kind: 'admitted' | 'duplicate' | 'blocked' | 'denied';
  run?: typeof runs.$inferSelect;
  message: string;
}

function roleAllowed(binding: RunProjectBinding, actor: RunActor): boolean {
  return binding.allowedRoles.some((r) => actor.roles.includes(r));
}

function activeKeyFor(parts: {
  project: string;
  repository_id: string;
  pr_number: number;
  head_sha: string;
  profile_digest: string;
  execution_mode: string;
}): string {
  return [parts.project, parts.repository_id, String(parts.pr_number), parts.head_sha, parts.profile_digest, parts.execution_mode].join('|');
}

export function threadNameFor(displayId: string, prNumber: number, headSha: string): string {
  return `PR #${prNumber} · ${headSha.slice(0, 7)} · ${displayId}`;
}

export interface AdmissionRequest {
  actor: RunActor;
  prNumber: number;
  repo: string;
  interactionId?: string;
  /** Simulated/trusted PR resolution for offline tests; production uses GitHub. */
  prFixture?: GitHubPr;
  deps?: RunDeps;
  priorRunDisplayId?: string;
  rerun?: boolean;
}

/** Resolve a PR via GitHub unless a fixture is supplied (tests). */
async function resolvePr(req: AdmissionRequest, binding: RunProjectBinding): Promise<GitHubPr> {
  if (req.prFixture) return req.prFixture;
  const cfg = getGitHubConfig();
  if (String(cfg.installationId) !== binding.githubInstallationId) {
    throw new Error('GitHub installation does not match this channel project.');
  }
  return getGitHubClient().getPull(cfg, binding.repo, req.prNumber, req.deps?.githubFetchImpl ?? req.deps?.fetchImpl);
}

interface ResolvedQueueManifest {
  manifest: QueueManifest | null;
  sourceSha: string | null;
}

/**
 * Fetch and parse `.ventero/queue.yaml` at the exact PR head SHA. Only the
 * real ClearML path uses queues; simulation keeps profile behavior. GitHub 404
 * means no manifest (profile queue unchanged). Other errors deny admission.
 */
async function resolveQueueManifest(
  req: AdmissionRequest,
  binding: RunProjectBinding,
  pr: GitHubPr,
): Promise<ResolvedQueueManifest> {
  if (binding.executionMode !== 'clearml') return { manifest: null, sourceSha: null };
  const cfg = getGitHubConfig();
  if (String(cfg.installationId) !== binding.githubInstallationId) {
    throw new Error('GitHub installation does not match this channel project.');
  }
  const file = await getGitHubClient().getFileAtRef(
    cfg,
    binding.repo,
    QUEUE_MANIFEST_PATH,
    pr.head.sha,
    req.deps?.githubFetchImpl ?? req.deps?.fetchImpl,
  );
  if (!file) return { manifest: null, sourceSha: null };
  return { manifest: parseQueueManifestYaml(file.content), sourceSha: pr.head.sha };
}

async function resolveTrustedProfile(binding: RunProjectBinding): Promise<RunProfile | null> {
  const profiles = await loadRunProfiles();
  return profileForBinding(binding, profiles);
}

/** Verify the binding channel and actor role before any external call. */
function roleMap(): Record<string, Role> {
  const map: Record<string, Role> = {};
  for (const [key, role] of [
    ['DISCORD_ROLE_ADMIN', 'admin'],
    ['DISCORD_ROLE_REVIEWER', 'reviewer'],
    ['DISCORD_ROLE_RESEARCHER', 'researcher'],
  ] as Array<[string, Role]>) {
    const value = process.env[key]?.trim();
    if (value) map[value] = role;
  }
  return map;
}

/** Live guild membership recheck at the admission boundary; member fetch failure denies. */
async function authorizeActor(
  actor: RunActor,
  fetchImpl?: typeof fetch,
): Promise<{ binding: RunProjectBinding; roles: Role[] } | { denied: string }> {
  const binding = await matchRunProject(actor.guildId, actor.channelId);
  if (!binding) return { denied: 'This channel is not bound to an approved Ventero project.' };
  if (!roleAllowed(binding, actor)) return { denied: 'Your Discord role is not authorized for this project channel.' };
  try {
    const cfg = discordBotConfig();
    try {
      await runtimeDiscordConfig();
    } catch {
      /* env-only fallback */
    }
    const member = await fetchGuildMember(cfg.botToken, actor.guildId, actor.userId, fetchImpl);
    const entitlements = resolveEntitlements(member.roles, roleMap());
    if (!entitlements.roles.some((r) => binding.allowedRoles.includes(r))) {
      return { denied: 'Your current Discord membership no longer grants access to this project.' };
    }
    return { binding, roles: entitlements.roles };
  } catch {
    return { denied: 'Could not verify current guild membership right now. Fail-closed: no run was created.' };
  }
}

/** Count active runs in the project, optionally excluding the run being rechecked. */
async function liveProjectQuota(binding: RunProjectBinding, excludeRunId?: string): Promise<boolean> {
  const active = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(runs)
    .where(
      and(
        eq(runs.project, binding.project),
        isNull(runs.terminal_at),
        eq(runs.admission_state, 'ADMITTED'),
        ...(excludeRunId ? [ne(runs.id, excludeRunId)] : []),
      ),
    )
    .then((rows) => rows[0]?.count ?? 0);
  return active < binding.maxActiveRuns;
}

/** Binding mode must agree with the process execution mode; simulation never crosses into ClearML. */
function modeAllowedForBinding(binding: RunProjectBinding): string | null {
  let active: 'simulation' | 'clearml';
  try {
    active = executionMode();
  } catch (e) {
    return `Execution mode is invalid: ${e instanceof Error ? e.message : String(e)}.`;
  }
  if (binding.executionMode !== active) {
    return `Run binding mode ${binding.executionMode} does not match this process execution mode ${active}.`;
  }
  if (binding.executionMode === 'clearml' && process.env.VENTERO_RUNS_DISPATCH_ENABLED !== 'true') {
    return 'Real ClearML dispatch is disabled by policy in this environment (VENTERO_RUNS_DISPATCH_ENABLED != true).';
  }
  return null;
}

/** Issue a denial/block run row and queue reporting to both destinations. */
async function createBlockedRun(params: {
  actor: RunActor;
  binding: RunProjectBinding;
  pr: GitHubPr;
  profile: RunProfile | null;
  repo: string;
  admissionState: 'BLOCKED' | 'WAITING_REVIEW';
  executionState: 'FAILED';
  stage: string;
  reason: string;
  remediation: string | null;
  interactionId: string;
  priorRunId?: string | null;
  requestedQueue?: string | null;
  maxRuntimeMinutes?: number | null;
}): Promise<typeof runs.$inferSelect> {
  const now = new Date();
  const displayId = await nextRunDisplayId();
  const headSha = params.pr.head.sha;
  const prUrl = params.pr.html_url;
  const digest = params.profile ? runProfileDigest(params.profile) : 'no-profile';
  const reason = `${params.reason}${params.remediation ? ` ${params.remediation}` : ''}`;
  const rows = await db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(runs)
      .values({
        display_id: displayId,
        project: params.binding.project,
        guild_id: params.actor.guildId,
        channel_id: params.actor.channelId,
        requester_id: params.actor.userId,
        interaction_id: params.interactionId,
        job_id: null,
        execution_mode: params.binding.executionMode,
        admission_state: params.admissionState,
        execution_state: params.executionState,
        notification_state: 'pending',
        dispatch_state: 'none',
        reason,
        repository_id: params.binding.repositoryId,
        repo: params.repo,
        pr_number: params.pr.number,
        head_sha: headSha,
        base_sha: params.pr.base.sha,
        pr_url: prUrl,
        profile_name: params.profile?.name ?? params.binding.approvedProfile,
        profile_version: params.profile?.version ?? params.binding.approvedProfileVersion,
        profile_digest: digest,
        artifact_id: null,
        prior_run_id: params.priorRunId ?? null,
        thread_name: threadNameFor(displayId, params.pr.number, headSha),
        requested_queue: params.requestedQueue ?? null,
        max_runtime_minutes: params.maxRuntimeMinutes ?? null,
        result: {
          latest_issue: reason,
          stage: params.stage,
          next_action: params.remediation,
        },
        created_at: now,
        updated_at: now,
        terminal_at: now,
        active_key: null,
      })
      .returning();
    await appendRunEvent(tx, {
      run_id: inserted.id,
      kind: 'policy.blocked',
      detail: { stage: params.stage, reason: params.reason, remediation: params.remediation, next_action: params.remediation },
      destinations: ['discord.parent', 'discord.thread', 'github.comment'],
      deliveryKind: 'terminal',
    });
    return [inserted];
  });
  return rows[0];
}

/** Block before a PR is resolved: no unverified PR reference is published. */
export async function denyBeforeResolve(params: {
  actor: RunActor;
  interactionId: string;
  reason: string;
  remediation?: string;
}): Promise<RunOutcome> {
  return {
    kind: 'denied',
    message: `${params.reason}${params.remediation ? ` ${params.remediation}` : ''}`,
  };
}

export async function submitRun(req: AdmissionRequest): Promise<RunOutcome> {
  const authorized = await authorizeActor(req.actor, req.deps?.fetchImpl);
  if ('denied' in authorized) return { kind: 'denied', message: authorized.denied };
  const acceptedActor: RunActor = { ...req.actor, roles: authorized.roles };
  const binding = authorized.binding;
  // A PR fixture bypasses GitHub only when an explicit test fetch is supplied;
  // it still follows admission and ClearML dispatch.
  if (req.prFixture && !req.deps?.githubFetchImpl && !simulationEnabled()) {
    return {
      kind: 'denied',
      message: 'Offline PR fixtures are only accepted in explicit simulation mode. Real dispatch requires GitHub verification.',
    };
  }
  if (req.repo.toLowerCase() !== binding.repo.toLowerCase()) {
    return { kind: 'denied', message: 'Pull request repository is not this channel project.' };
  }
  const modeIssue = modeAllowedForBinding(binding);
  if (modeIssue) return { kind: 'blocked', message: modeIssue };
  if (!(await liveProjectQuota(binding))) {
    return { kind: 'blocked', message: `Project quota reached (${binding.maxActiveRuns} active run(s)).` };
  }

  let pr: GitHubPr;
  try {
    pr = await resolvePr(req, binding);
  } catch (e) {
    return { kind: 'denied', message: `Could not resolve the pull request: ${e instanceof Error ? e.message : String(e)}. Nothing was published.` };
  }
  const profile = await resolveTrustedProfile(binding);
  const artifact = profile ? await findApprovedArtifact(profile, binding.repositoryId, pr.head.sha) : null;
  const decision = evaluatePrPolicy({ pr, binding, profile, artifact });

  if (!decision.allowed) {
    const admissionState = decision.stage === 'artifact' || decision.stage === 'repo-isolation' ? 'WAITING_REVIEW' : 'BLOCKED';
    const row = await createBlockedRun({
      actor: acceptedActor,
      binding,
      pr,
      profile,
      repo: binding.repo,
      admissionState,
      executionState: 'FAILED',
      stage: decision.stage,
      reason: decision.reason ?? 'Policy blocked.',
      remediation: decision.remediation,
      interactionId: req.interactionId ?? '',
    });
    return {
      kind: 'blocked',
      run: row,
      message: `Blocked at ${decision.stage}: ${decision.reason ?? 'policy'} ${decision.remediation ?? ''}`.trim(),
    };
  }

  let queueManifest: QueueManifest | null = null;
  try {
    queueManifest = (await resolveQueueManifest(req, binding, pr)).manifest;
  } catch (e) {
    const reason = `Queue manifest rejected: ${e instanceof Error ? e.message : String(e)}`;
    const row = await createBlockedRun({
      actor: acceptedActor,
      binding,
      pr,
      profile,
      repo: binding.repo,
      admissionState: 'BLOCKED',
      executionState: 'FAILED',
      stage: 'queue',
      reason,
      remediation: `Fix ${QUEUE_MANIFEST_PATH} for the declared queue and run the command again.`,
      interactionId: req.interactionId ?? '',
    });
    return { kind: 'blocked', run: row, message: `Blocked at queue: ${reason}` };
  }
  if (queueManifest) {
    const requestedQueue = queueManifest.queue;
    const runtime = RUNTIME_CATALOG[queueManifest.image];
    const imageMismatch = !runtime || queueManifest.entrypoint !== profile!.entrypoint;
    const authorization = await authorizeQueueSelection({
      queueName: requestedQueue,
      project: binding.project,
      roles: acceptedActor.roles,
    });
    const reason = imageMismatch
      ? `Queue manifest for requested queue \`${requestedQueue}\` image/entrypoint does not match the approved profile artifact.`
      : authorization.allowed
        ? null
        : authorization.reason;
    if (reason) {
      const remediation = imageMismatch
        ? 'Align .ventero/queue.yaml image/entrypoint with the approved profile and rerun.'
        : `Request authorization for queue \`${requestedQueue}\` or ask an operator to review it. Never substituted.`;
      const row = await createBlockedRun({
        actor: acceptedActor,
        binding,
        pr,
        profile,
        repo: binding.repo,
        admissionState: 'BLOCKED',
        executionState: 'FAILED',
        stage: 'queue',
        reason,
        remediation,
        interactionId: req.interactionId ?? '',
        requestedQueue,
        maxRuntimeMinutes: queueManifest.max_runtime_minutes,
      });
      return { kind: 'blocked', run: row, message: `Blocked at queue: ${reason} ${remediation}`.trim() };
    }
  }

  const profileDigest = runProfileDigest(profile!);
  const activeKey = activeKeyFor({
    project: binding.project,
    repository_id: binding.repositoryId,
    pr_number: pr.number,
    head_sha: pr.head.sha,
    profile_digest: profileDigest,
    execution_mode: binding.executionMode,
  });

  // Duplicate active run: return the existing authorized thread.
  const [existing] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.active_key, activeKey), isNull(runs.terminal_at)))
    .limit(1);
  if (existing) {
    if (existing.requester_id === req.actor.userId || req.actor.roles.includes('admin')) {
      return {
        kind: 'duplicate',
        run: existing,
        message: existing.thread_id
          ? `Run \`${existing.display_id}\` is already active: <#${existing.thread_id}>`
          : `Run \`${existing.display_id}\` is already active.`,
      };
    }
    return { kind: 'duplicate', message: 'An active run already exists for this PR revision. No duplicate was created.' };
  }

  // After completion, identical inputs return the prior admitted result unless
  // rerun is explicit. Earlier blocked (e.g. missing artifact) runs are not
  // results and never suppress a fresh admission after review.
  const [priorCompleted] = await db
    .select()
    .from(runs)
    .where(
      and(
        eq(runs.project, binding.project),
        eq(runs.repository_id, binding.repositoryId),
        eq(runs.pr_number, pr.number),
        eq(runs.head_sha, pr.head.sha),
        eq(runs.profile_digest, profileDigest),
        eq(runs.execution_mode, binding.executionMode),
        eq(runs.admission_state, 'ADMITTED'),
        isNotNull(runs.terminal_at),
      ),
    )
    .orderBy(desc(runs.created_at))
    .limit(1);
  if (priorCompleted && !req.rerun) {
    return {
      kind: 'duplicate',
      run: priorCompleted,
      message: `PR #${pr.number} @ ${pr.head.sha.slice(0, 7)} already has result \`${priorCompleted.display_id}\` (${priorCompleted.execution_state}). Use \`/ventero rerun run:${priorCompleted.display_id}\` for a deliberate rerun.`,
    };
  }
  const prior = req.priorRunDisplayId
    ? await lookupRunByDisplayId(req.priorRunDisplayId, binding)
    : null;
  if (req.rerun && !prior && req.priorRunDisplayId) {
    return { kind: 'denied', message: `Run \`${req.priorRunDisplayId}\` is not available in this project.` };
  }
  if (req.rerun && prior && !prior.terminal_at) {
    return {
      kind: 'blocked',
      run: prior,
      message: `Run \`${prior.display_id}\` is not terminal (${prior.execution_state}); ambiguous or active work cannot be rerun.`,
    };
  }

  const outcome = await admitAndMaybeDispatch({
    actor: acceptedActor,
    binding,
    pr,
    profile: profile!,
    profileDigest,
    artifactId: artifact!.id,
    interactionId: req.interactionId ?? '',
    priorRunId: prior?.id ?? null,
    activeKey,
    prFixture: req.prFixture,
    fetchImpl: req.deps?.fetchImpl,
    githubFetchImpl: req.deps?.githubFetchImpl,
    queueManifest,
  });
  return outcome;
}

async function lookupRunByDisplayId(displayId: string, binding: RunProjectBinding) {
  const clean = displayId.trim().replace(/^run:/i, '');
  const [row] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.display_id, clean), eq(runs.project, binding.project)))
    .limit(1);
  return row ?? null;
}

export async function lookupRun(displayId: string): Promise<typeof runs.$inferSelect | null> {
  const clean = displayId.trim().replace(/^run:/i, '');
  const [row] = await db.select().from(runs).where(eq(runs.display_id, clean)).limit(1);
  return row ?? null;
}

/** Recheck live membership, PR, artifact provenance, mode and quota (excluding self) before dispatch. */
async function recheckBeforeDispatch(params: {
  actor: RunActor;
  binding: RunProjectBinding;
  run: typeof runs.$inferSelect;
  pr: GitHubPr;
  profile: RunProfile;
  artifactId: string;
  effectiveQueue: string;
  queueManifest: QueueManifest | null;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; roles: Role[] } | { ok: false; reason: string }> {
  const modeIssue = modeAllowedForBinding(params.binding);
  if (modeIssue) return { ok: false, reason: modeIssue };
  const live = await authorizeActor(params.actor, params.fetchImpl);
  if ('denied' in live) return { ok: false, reason: live.denied };
  if (live.binding.project !== params.binding.project || live.binding.id !== params.binding.id) {
    return { ok: false, reason: 'Channel project binding changed; admission is no longer valid.' };
  }
  if (!roleAllowed(live.binding, { ...params.actor, roles: live.roles })) {
    return { ok: false, reason: 'Requester no longer holds a role authorized for this project.' };
  }
  const artifact = await findApprovedArtifact(params.profile, params.binding.repositoryId, params.run.head_sha);
  if (!artifact) {
    return { ok: false, reason: `Approved artifact for ${params.run.head_sha.slice(0, 7)} is missing or revoked.` };
  }
  if (artifact.id !== params.artifactId) {
    return { ok: false, reason: 'Approved artifact changed after admission; a fresh review is required.' };
  }
  const decision = evaluatePrPolicy({ pr: params.pr, binding: params.binding, profile: params.profile, artifact });
  if (!decision.allowed) {
    return { ok: false, reason: `${decision.reason ?? 'Policy blocked.'}${decision.remediation ? ` ${decision.remediation}` : ''}` };
  }
  if (!(await liveProjectQuota(params.binding, params.run.id))) {
    return { ok: false, reason: 'Project quota is full.' };
  }
  if (params.queueManifest) {
    const authorization = await authorizeQueueSelection({
      queueName: params.effectiveQueue,
      project: params.binding.project,
      roles: live.roles,
    });
    if (!authorization.allowed) {
      return { ok: false, reason: authorization.reason ?? `Requested queue \`${params.effectiveQueue}\` is not authorized.` };
    }
  }
  return { ok: true, roles: live.roles };
}

async function admitAndMaybeDispatch(params: {
  actor: RunActor;
  binding: RunProjectBinding;
  pr: GitHubPr;
  profile: RunProfile;
  profileDigest: string;
  artifactId: string;
  interactionId: string;
  priorRunId: string | null;
  activeKey: string;
  prFixture?: GitHubPr;
  fetchImpl?: typeof fetch;
  githubFetchImpl?: typeof fetch;
  queueManifest: QueueManifest | null;
}): Promise<RunOutcome> {
  const { actor, binding, pr, profile, queueManifest } = params;
  const now = new Date();
  const displayId = await nextRunDisplayId();
  const effectiveQueue = queueManifest?.queue ?? profile.clearMlQueue;
  const effectiveMaxRuntime = queueManifest
    ? queueManifest.max_runtime_minutes
    : Math.min(profile.maxRuntimeMinutes, binding.budgetMinutes);
  const manifest = {
    version: 1 as const,
    kind: (effectiveMaxRuntime > 10 ? 'training' : 'smoke') as 'training' | 'smoke',
    image: 'pytorch-2-7-cuda12',
    dataset: profile.dataset,
    entrypoint: profile.entrypoint,
    params: {
      run_id: displayId,
      commit_sha: pr.head.sha,
      code_revision: profile.codeRevision,
      evaluation_contract: profile.evaluationContract,
      profile: `${profile.name}@${profile.version}`,
      ...(queueManifest ? { queue: queueManifest.queue, queue_manifest: 'v1' } : {}),
    },
    resources: profile.resources,
    max_runtime_minutes: effectiveMaxRuntime,
    checkpoints: [] as string[],
    outputs: [] as string[],
  };
  const parsedManifest = parseManifest(manifest);
  if (parsedManifest.issues.length) {
    return { kind: 'blocked', message: `Profile manifest invalid: ${parsedManifest.issues.join('; ')}` };
  }

  let admittedRow: JobRow | null = null;
  let runRow!: typeof runs.$inferSelect;

  // Create run + job atomically; the active_key unique index arbitrates concurrency.
  try {
    await db.transaction(async (tx) => {
      const [insertedRun] = await tx
        .insert(runs)
        .values({
          display_id: displayId,
          project: binding.project,
          guild_id: actor.guildId,
          channel_id: actor.channelId,
          requester_id: actor.userId,
          interaction_id: params.interactionId,
          job_id: null,
          execution_mode: binding.executionMode,
          admission_state: 'ADMITTED',
          execution_state: 'PENDING',
          notification_state: 'pending',
          dispatch_state: 'none',
          repository_id: binding.repositoryId,
          repo: binding.repo,
          pr_number: pr.number,
          head_sha: pr.head.sha,
          base_sha: pr.base.sha,
          pr_url: pr.html_url,
          profile_name: profile.name,
          profile_version: profile.version,
          profile_digest: params.profileDigest,
          artifact_id: params.artifactId,
          prior_run_id: params.priorRunId,
          thread_name: threadNameFor(displayId, pr.number, pr.head.sha),
          result: {},
          requested_queue: effectiveQueue,
          max_runtime_minutes: effectiveMaxRuntime,
          created_at: now,
          updated_at: now,
          active_key: params.activeKey,
        })
        .returning();
      runRow = insertedRun;
      await appendRunEvent(tx, {
        run_id: insertedRun.id,
        kind: 'run.authorized',
        detail: { requester_id: actor.userId, pr: pr.number, head: pr.head.sha },
        destinations: ['discord.parent', 'discord.thread', 'github.comment'],
        deliveryKind: 'summary',
      });
    });
  } catch (e) {
    const [raced] = await db
      .select()
      .from(runs)
      .where(and(eq(runs.active_key, params.activeKey), isNull(runs.terminal_at)))
      .limit(1);
    if (raced) {
      return {
        kind: 'duplicate',
        run: raced,
        message: raced.thread_id ? `Run \`${raced.display_id}\` is already active: <#${raced.thread_id}>` : `Run \`${raced.display_id}\` is already active.`,
      };
    }
    throw e;
  }

  // Job is created directly in APPROVED for auto-admitted runs; state machine still
  // records transitions through transitionJob on the dispatch path.
  const job = await admitJob(
    {
      repo: binding.repo,
      project: binding.project,
      commit_sha: pr.head.sha,
      template: undefined,
      manifest,
      priority: 0,
      trust_profile: 'TRUSTED_SMOKE',
      max_runtime_minutes: effectiveMaxRuntime,
      vram_gb_required: 4,
      needs_bf16: false,
      params: manifest.params,
    },
    {
      actor: actor.userId,
      role: actor.roles.includes('admin') ? 'admin' : actor.roles.includes('reviewer') ? 'reviewer' : 'researcher',
      guildId: actor.guildId,
      idempotencyKey: `run:${runRow.id}`,
      origin: 'DISCORD_RUN',
      project: binding.project,
      environment: 'development',
      official: false,
      reviewedImage: { image: profile.image, digest: profile.imageDigest },
    },
  );
  admittedRow = job.row;
  await db.update(runs).set({ job_id: admittedRow.id, updated_at: new Date() }).where(eq(runs.id, runRow.id));
  runRow = { ...runRow, job_id: admittedRow.id };

  // Simulated or trusted dispatch: approve then dispatch through shared service.
  const admittedDisplay = runRow;
  let current = admittedRow;
  if (current.state === 'PENDING_REVIEW') current = await approveJob(current, actor.userId);
  await recordRunEvent(admittedDisplay.id, 'run.approved', {});

  // A concurrent submit can race the active_key insert; the job/lookup above is
  // only reached after a fresh insert, so no second intent or dispatch starts.

  // Re-resolve the PR from GitHub immediately before dispatch. Fail-closed:
  // never reuse the earlier snapshot when the live recheck fails, and never
  // use a fixture as justification in real mode (guarded at submitRun).
  let pr2: GitHubPr;
  try {
    pr2 = await resolvePr(
      { actor, prNumber: pr.number, repo: binding.repo, prFixture: params.prFixture, deps: { githubFetchImpl: params.githubFetchImpl ?? params.fetchImpl, fetchImpl: params.fetchImpl } },
      binding,
    );
  } catch (e) {
    const reason = `Could not re-verify the pull request before dispatch: ${e instanceof Error ? e.message : String(e)}`;
    let heldJob: JobRow = current;
    if (heldJob.state === 'APPROVED') {
      heldJob = await transitionJob(heldJob, 'WAITING_FOR_RESOURCES', {
        actor: actor.userId,
        eventType: 'run.precheck_failed',
        detail: { reason },
      });
    }
    if (heldJob.state === 'WAITING_FOR_RESOURCES') {
      await transitionJob(heldJob, 'BLOCKED', {
        actor: actor.userId,
        eventType: 'run.precheck_failed',
        detail: { reason },
      }).catch(() => undefined);
    }
    const failed = await finalizeRun(admittedDisplay, 'FAILED', { latest_issue: reason, stage: 'pr' });
    return { kind: 'blocked', run: failed, message: `Dispatch held: ${reason}` };
  }
  const runId = admittedDisplay.id;
  const check = await recheckBeforeDispatch({
    actor,
    binding,
    run: admittedDisplay,
    pr: pr2,
    profile,
    artifactId: params.artifactId,
    effectiveQueue,
    queueManifest,
    fetchImpl: params.fetchImpl,
  });
  if (!check.ok) {
    // APPROVED cannot go directly to FAILED/BLOCKED in v1: move through the
    // legal resource-wait state (and BLOCKED for audit) before finalizing.
    let blockedJob: JobRow = current;
    if (blockedJob.state === 'APPROVED') {
      blockedJob = await transitionJob(blockedJob, 'WAITING_FOR_RESOURCES', {
        actor: actor.userId,
        eventType: 'run.precheck_failed',
        detail: { reason: check.reason },
      });
    }
    if (blockedJob.state === 'WAITING_FOR_RESOURCES') {
      await transitionJob(blockedJob, 'BLOCKED', {
        actor: actor.userId,
        eventType: 'run.precheck_failed',
        detail: { reason: check.reason },
      }).catch(() => undefined);
    }
    const failed = await finalizeRun(admittedDisplay, 'FAILED', { latest_issue: check.reason });
    return { kind: 'blocked', run: failed, message: `Dispatch held: ${check.reason}` };
  }

  const attemptMarker = `ventero:${runId}:1`;
  try {
    // Approved profile queue: ClearML alone schedules and assigns the worker.
    const preflight = await preflightDispatch(current, effectiveQueue);
    const dispatched = await dispatchJob(current, actor.userId, preflight, {
      createTask: {
        comment: `Ventero run ${admittedDisplay.display_id} · PR #${pr.number} · ${admittedDisplay.head_sha.slice(0, 7)}`,
        tags: [
          `ventero_run:${admittedDisplay.display_id}`,
          `ventero_sha:${admittedDisplay.head_sha}`,
          `ventero_pr:${pr.number}`,
          `ventero_repo:${binding.repositoryId}`,
          `ventero_profile:${profile.name}@${profile.version}`,
          `ventero_marker:${attemptMarker}`,
        ],
      },
      intent: binding.executionMode === 'clearml' ? { runId, attemptMarker } : undefined,
    });
    const updated = await db.transaction(async (tx) => {
      await tx
        .update(runs)
        .set({
          execution_state: 'QUEUED',
          dispatch_state: 'enqueued',
          admission_state: 'ADMITTED',
          reason: null,
          task_id: dispatched.external_id,
          attempt_marker: attemptMarker,
          updated_at: new Date(),
        })
        .where(eq(runs.id, runId));
      await appendRunEvent(tx, {
        run_id: runId,
        kind: 'run.queued',
        detail: { task_id: dispatched.external_id, queue: dispatched.queue, backend: dispatched.backend },
        destinations: ['discord.thread', 'github.comment'],
        deliveryKind: 'milestone',
      });
      const [fresh] = await tx.select().from(runs).where(eq(runs.id, runId)).limit(1);
      return fresh;
    });
    return { kind: 'admitted', run: updated, message: `Run \`${admittedDisplay.display_id}\` admitted.` };
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    const [intent] = binding.executionMode === 'clearml'
      ? await db
          .select()
          .from(runDispatchIntents)
          .where(eq(runDispatchIntents.attempt_marker, attemptMarker))
          .limit(1)
      : [];
    // An intent that exists and is not definitively FAILED may have created or
    // enqueued a ClearML task. Hold the run non-terminal (keeps active_key, no
    // duplicate run/job) for marker-based reconciliation; never blind-retry.
    // No intent means the failure happened before any remote mutation.
    const ambiguous = binding.executionMode === 'clearml' && Boolean(intent) && intent!.state !== 'FAILED';
    if (ambiguous) {
      const held = await holdAmbiguousDispatch({
        runId,
        jobId: current.id,
        marker: attemptMarker,
        reason,
      });
      return {
        kind: 'blocked',
        run: held,
        message: `Dispatch unconfirmed: ${reason}. Held for reconciliation; no duplicate run or blind re-enqueue.`,
      };
    }
    let failedJob: JobRow = current;
    if (failedJob.state === 'APPROVED') {
      failedJob = await transitionJob(failedJob, 'WAITING_FOR_RESOURCES', {
        actor: actor.userId,
        eventType: 'run.dispatch_failed',
        detail: { reason },
      });
    }
    if (failedJob.state === 'WAITING_FOR_RESOURCES') {
      await transitionJob(failedJob, 'BLOCKED', {
        actor: actor.userId,
        eventType: 'run.dispatch_failed',
        detail: { reason },
      }).catch(() => undefined);
    } else if (failedJob.state === 'QUEUED') {
      await transitionJob(failedJob, 'INTERRUPTED', {
        actor: actor.userId,
        eventType: 'run.dispatch_failed',
        detail: { reason },
      }).catch(() => undefined);
    }
    const failed = await finalizeRun(admittedDisplay, 'FAILED', { latest_issue: reason, stage: 'dispatch' });
    return { kind: 'blocked', run: failed, message: `Dispatch failed: ${reason}` };
  }
}

/** Mark a run terminal exactly once; clears the active key and queues final notifications. */
export async function finalizeRun(
  run: typeof runs.$inferSelect,
  state: 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'TIMED_OUT',
  extra: { metrics?: Record<string, number>; latest_issue?: string | null; stage?: string; attempt?: number } = {},
): Promise<typeof runs.$inferSelect> {
  const now = new Date();
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(runs).where(eq(runs.id, run.id)).limit(1).for('update');
    if (!current) throw new Error(`run ${run.id} missing`);
    if (isTerminalRun(current)) return current;
    const previousResult = (current.result ?? {}) as Record<string, unknown>;
    const result = {
      ...previousResult,
      ...(extra.metrics ? { metrics: extra.metrics } : {}),
      ...(extra.latest_issue !== undefined ? { latest_issue: extra.latest_issue } : {}),
      ...(extra.stage ? { stage: extra.stage } : {}),
      ...(extra.attempt ? { attempt: extra.attempt } : {}),
    };
    const [updated] = await tx
      .update(runs)
      .set({
        execution_state: state,
        result,
        reason: extra.latest_issue ?? current.reason ?? null,
        terminal_at: now,
        updated_at: now,
        active_key: null,
      })
      .where(eq(runs.id, run.id))
      .returning();
    await appendRunEvent(tx, {
      run_id: run.id,
      kind: state === 'COMPLETED' ? 'run.completed' : state === 'CANCELLED' ? 'run.cancelled' : 'run.failed',
      detail: { state, ...(extra.latest_issue ? { latest_issue: extra.latest_issue } : {}) },
      destinations: ['discord.parent', 'discord.thread', 'github.comment'],
      deliveryKind: 'terminal',
    });
    return updated;
  });
}

export interface CancelResult {
  kind: 'cancelling' | 'cancelled' | 'denied' | 'terminal';
  message: string;
  run?: typeof runs.$inferSelect;
}

/** Only the requester or an authorized operator may cancel; cross-project never reveals details. */
export async function cancelRun(params: {
  actor: RunActor;
  displayId: string;
  operator?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<CancelResult> {
  const run = await lookupRun(params.displayId);
  if (!run) return { kind: 'denied', message: 'Run not found or not accessible.' };
  const channelId = run.thread_id && params.actor.channelId === run.thread_id ? run.channel_id : params.actor.channelId;
  const authorized = await authorizeActor({ ...params.actor, channelId }, params.fetchImpl);
  if ('denied' in authorized || authorized.binding.project !== run.project) {
    return { kind: 'denied', message: 'Run not found or not accessible.' };
  }
  const canCancel =
    run.requester_id === params.actor.userId ||
    params.actor.roles.includes('admin') ||
    params.operator === true;
  if (!canCancel) return { kind: 'denied', message: 'Only the requester or an authorized operator may cancel this run.' };
  if (run.terminal_at) return { kind: 'terminal', run, message: `Run \`${run.display_id}\` is already terminal (${run.execution_state}).` };
  if (run.cancel_requested_at) return { kind: 'cancelling', run, message: `Cancellation already requested for \`${run.display_id}\`.` };

  const now = new Date();
  await db
    .update(runs)
    .set({ cancel_requested_at: now, cancel_requested_by: params.actor.userId, updated_at: now })
    .where(eq(runs.id, run.id));
  await recordRunEvent(run.id, 'run.cancel_requested', { by: params.actor.userId });

  if (run.job_id) {
    const [job] = await db.select().from(jobs).where(eq(jobs.id, run.job_id)).limit(1);
    if (job) {
      if (['QUEUED', 'STARTING', 'RUNNING'].includes(job.state)) {
        await transitionJob(job as JobRow, 'CANCELLING', { actor: params.actor.userId, eventType: 'run.cancel' });
        if (simulationEnabled() && run.execution_mode === 'simulation') scheduleSimulation(job.id);
        if (run.execution_mode === 'clearml' && run.task_id && process.env.VENTERO_RUNS_DISPATCH_ENABLED === 'true') {
          try {
            await resolveClearMlConnection();
            await stopTask(run.task_id, getClearMLClient());
          } catch (e) {
            await recordRunEvent(run.id, 'run.cancel_stop_failed', {
              error: e instanceof Error ? e.message : String(e),
            });
            return {
              kind: 'cancelling',
              run: { ...run, cancel_requested_at: now },
              message: `Cancellation recorded for \`${run.display_id}\`; stop request failed and will be reconciled. State stays CANCELLING.`,
            };
          }
        }
        return { kind: 'cancelling', run: { ...run, cancel_requested_at: now }, message: `Cancellation requested for \`${run.display_id}\`. State remains CANCELLING until the executor confirms.` };
      }
      if (job.state === 'CANCELLING') {
        return { kind: 'cancelling', run, message: `\`${run.display_id}\` is already cancelling.` };
      }
      if (['FAILED', 'TIMED_OUT', 'INTERRUPTED'].includes(job.state)) {
        const failed = await finalizeRun(run, 'FAILED', { latest_issue: 'Cancelled before execution confirmed termination.' });
        return { kind: 'cancelled', run: failed, message: `\`${run.display_id}\` is cancelled.` };
      }
    }
  }
  // No dispatch started: cancel immediately.
  const cancelled = await finalizeRun(run, 'CANCELLED', {});
  await recordAudit({ event_type: 'run.cancelled', user_id: params.actor.userId, detail: { run: run.display_id } }).catch(() => undefined);
  return { kind: 'cancelled', run: cancelled, message: `\`${run.display_id}\` is cancelled.` };
}

/** Record a runner metric/event from simulation or ClearML reconciliation. */
export async function recordRunMetric(runId: string, metrics: Record<string, number>): Promise<void> {
  await db
    .update(runs)
    .set({ result: sql`${runs.result} || ${JSON.stringify({ metrics })}::jsonb`, updated_at: new Date() })
    .where(eq(runs.id, runId));
}

type ClearMlTarget = 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';

/** Walk legal job transitions, including a held APPROVED/BLOCKED/WAITING job. */
async function transitionJobToward(
  job: JobRow,
  target: 'QUEUED' | ClearMlTarget,
  meta: { eventType: string; detail: Record<string, unknown> },
): Promise<JobRow | null> {
  let current = job;
  const terminal = ['COMPLETED', 'FAILED', 'CANCELLED', 'REJECTED'].includes(current.state);
  if (target === 'QUEUED') {
    if (current.state === 'QUEUED') return current;
    if (terminal) return null;
    if (current.state === 'APPROVED' || current.state === 'BLOCKED') {
      current = await transitionJob(current, 'WAITING_FOR_RESOURCES', { actor: 'scheduler', ...meta });
    }
    if (current.state === 'WAITING_FOR_RESOURCES') {
      current = await transitionJob(current, 'QUEUED', { actor: 'scheduler', ...meta });
    }
    return current.state === 'QUEUED' ? current : null;
  }
  if (target === 'CANCELLED') {
    if (current.state === 'CANCELLED') return current;
    if (current.state === 'APPROVED' || current.state === 'BLOCKED') {
      current = await transitionJob(current, 'WAITING_FOR_RESOURCES', { actor: 'scheduler', ...meta });
    }
    if (current.state === 'WAITING_FOR_RESOURCES') {
      current = await transitionJob(current, 'QUEUED', { actor: 'scheduler', ...meta });
    }
    if (current.state === 'QUEUED') {
      return transitionJob(current, 'CANCELLED', { actor: 'scheduler', ...meta });
    }
    if (current.state === 'STARTING' || current.state === 'RUNNING') {
      current = await transitionJob(current, 'CANCELLING', { actor: 'scheduler', ...meta });
    }
    if (current.state === 'CANCELLING') {
      return transitionJob(current, 'CANCELLED', { actor: 'scheduler', ...meta });
    }
    return null;
  }
  if (terminal) return current.state === target ? current : null;
  if (current.state === 'APPROVED' || current.state === 'BLOCKED') {
    current = await transitionJob(current, 'WAITING_FOR_RESOURCES', { actor: 'scheduler', ...meta });
  }
  if (current.state === 'WAITING_FOR_RESOURCES') {
    current = await transitionJob(current, 'QUEUED', { actor: 'scheduler', ...meta });
  }
  const path = clearmlTransitionPath(current.state as JobState, target);
  if (!path) return current.state === target ? current : null;
  for (const next of path) {
    current = await transitionJob(current, next, { actor: 'scheduler', ...meta });
  }
  return current;
}

/** Apply a ClearML task status to the bound run/job, cancellation-aware. */
export async function applyClearMlRunStatus(run: typeof runs.$inferSelect, taskStatus: string): Promise<void> {
  if (!run.job_id) return;
  const [job] = await db.select().from(jobs).where(eq(jobs.id, run.job_id)).limit(1);
  if (!job) return;
  const cancelling = Boolean(run.cancel_requested_at) || job.state === 'CANCELLING';
  const mapped = mapClearMlTaskStatus(taskStatus, { cancelling });
  if (!mapped.target) return;
  const meta = {
    eventType: 'job.clearml_sync',
    detail: { run: run.display_id, task_id: run.task_id, clearml_status: taskStatus },
  };
  const moved = await transitionJobToward(job as JobRow, mapped.target, meta);
  if (!moved) return;
  if (mapped.target === 'COMPLETED' || mapped.target === 'FAILED' || mapped.target === 'CANCELLED') {
    await finalizeRun(run, mapped.target, {
      latest_issue: mapped.target === 'COMPLETED' ? null : mapped.target === 'CANCELLED' ? 'Cancelled by request.' : `Execution ${taskStatus}.`,
    });
  } else if (mapped.target === 'RUNNING') {
    const [fresh] = await db.select().from(runs).where(eq(runs.id, run.id)).limit(1);
    if (!fresh || fresh.terminal_at || fresh.execution_state === 'RUNNING') return;
    await db.update(runs).set({ execution_state: 'RUNNING', updated_at: new Date() }).where(eq(runs.id, run.id));
    await recordRunEvent(run.id, 'run.running', { task_id: run.task_id });
  }
}

/**
 * Reconcile unconfirmed dispatch intents against ClearML by their unique attempt
 * marker. A found task is bound once and its real remote status is applied
 * (including an already-completed task); absence leaves the intent AMBIGUOUS
 * for an operator. Never re-enqueues and never converts an outage into success.
 */
export async function reconcileAmbiguousDispatchIntents(): Promise<{ bound: number; held: number }> {
  const intents = await db
    .select()
    .from(runDispatchIntents)
    .where(inArray(runDispatchIntents.state, ['CREATED', 'TASK_CREATED', 'AMBIGUOUS']))
    .limit(50);
  let bound = 0;
  let held = 0;
  for (const intent of intents) {
    let task: { id: string; status: string; queue?: string | null; tags?: string[] } | null = null;
    try {
      await resolveClearMlConnection();
      const client = getClearMLClient();
      const found = await listTasks(
        {
          project: (await resolveClearMlTargets()).project,
          tags: [`ventero_marker:${intent.attempt_marker}`],
          limit: 10,
        },
        client,
      );
      task = found.find((t) => t.tags?.includes(`ventero_marker:${intent.attempt_marker}`)) ?? null;
      if (!task && intent.clearml_task_id) {
        task = await getTask(intent.clearml_task_id, getClearMLClient());
      }
    } catch {
      // ClearML unreachable: hold without mutating the run/intent.
      held += 1;
      continue;
    }
    if (!task) {
      const [parked] = await db
        .update(runDispatchIntents)
        .set({ state: 'AMBIGUOUS', error: 'no ClearML task matched attempt marker; held', updated_at: new Date() })
        .where(
          and(
            eq(runDispatchIntents.id, intent.id),
            inArray(runDispatchIntents.state, ['CREATED', 'TASK_CREATED']),
          ),
        )
        .returning({ id: runDispatchIntents.id });
      const [run] = await db.select().from(runs).where(eq(runs.id, intent.run_id)).limit(1);
      if (run && !run.terminal_at) {
        await holdAmbiguousDispatch({
          runId: run.id,
          jobId: run.job_id,
          marker: intent.attempt_marker,
          reason: parked ? 'no ClearML task matched attempt marker' : 'already held; still unconfirmed',
        });
      }
      if (parked) held += 1;
      continue;
    }
    let run: typeof runs.$inferSelect | null = null;
    let newlyBound = false;
    try {
      const boundResult = await db.transaction(async (tx): Promise<{ run: typeof runs.$inferSelect | null; newlyBound: boolean }> => {
        const [locked] = await tx
          .select()
          .from(runDispatchIntents)
          .where(eq(runDispatchIntents.id, intent.id))
          .limit(1)
          .for('update');
        if (!locked || !['CREATED', 'TASK_CREATED', 'AMBIGUOUS'].includes(locked.state)) {
          return { run: null, newlyBound: false };
        }
        const [existing] = await tx.select().from(runs).where(eq(runs.id, locked.run_id)).limit(1).for('update');
        await tx
          .update(runDispatchIntents)
          .set({ state: 'ENQUEUED', clearml_task_id: task!.id, error: null, updated_at: new Date() })
          .where(eq(runDispatchIntents.id, locked.id));
        if (!existing || existing.terminal_at) return { run: existing ?? null, newlyBound: false };
        const mapped = mapClearMlTaskStatus(task!.status, { cancelling: Boolean(existing.cancel_requested_at) });
        const queued = mapped.target === null || mapped.target === 'RUNNING';
        const [updated] = await tx
          .update(runs)
          .set({
            dispatch_state: 'enqueued',
            admission_state: 'ADMITTED',
            execution_state: queued ? 'QUEUED' : existing.execution_state,
            task_id: task!.id,
            reason: queued ? null : existing.reason,
            updated_at: new Date(),
          })
          .where(eq(runs.id, existing.id))
          .returning();
        if (queued) {
          await appendRunEvent(tx, {
            run_id: existing.id,
            kind: 'run.queued',
            detail: { task_id: task!.id, queue: task!.queue ?? null, backend: 'clearml', reconciled: true },
            destinations: ['discord.thread', 'github.comment'],
            deliveryKind: 'milestone',
          });
        }
        return { run: updated, newlyBound: true };
      });
      run = boundResult.run;
      newlyBound = boundResult.newlyBound;
    } catch {
      held += 1;
      continue;
    }
    if (!run) continue;
    if (newlyBound && !run.terminal_at) bound += 1;
    if (run.terminal_at || !run.job_id) continue;
    const [job] = await db.select().from(jobs).where(eq(jobs.id, run.job_id)).limit(1);
    if (!job) continue;
    const cancelling = Boolean(run.cancel_requested_at) || job.state === 'CANCELLING';
    const mapped = mapClearMlTaskStatus(task.status, { cancelling });
    if (mapped.target === null || mapped.target === 'RUNNING') {
      await transitionJobToward(job as JobRow, 'QUEUED', {
        eventType: 'job.reconciled_enqueue',
        detail: { task_id: task.id, backend: 'clearml', external_id: task.id },
      }).catch(() => null);
    }
    if (mapped.target === null) continue;
    try {
      const moved = await transitionJobToward(job as JobRow, mapped.target, {
        eventType: 'job.reconciled_enqueue',
        detail: { task_id: task.id, backend: 'clearml', external_id: task.id, clearml_status: task.status },
      });
      if (!moved) continue;
      if (mapped.target === 'COMPLETED' || mapped.target === 'FAILED' || mapped.target === 'CANCELLED') {
        await finalizeRun(run, mapped.target, {
          latest_issue:
            mapped.target === 'COMPLETED'
              ? null
              : mapped.target === 'CANCELLED'
                ? 'Cancelled by request.'
                : `Execution ${task.status}.`,
          stage: 'dispatch',
        });
      } else if (mapped.target === 'RUNNING') {
        const [fresh] = await db.select().from(runs).where(eq(runs.id, run.id)).limit(1);
        if (fresh && !fresh.terminal_at && fresh.execution_state !== 'RUNNING') {
          await db.update(runs).set({ execution_state: 'RUNNING', updated_at: new Date() }).where(eq(runs.id, run.id));
          await recordRunEvent(run.id, 'run.running', { task_id: task.id });
        }
      }
    } catch {
      // Leave bound task_id/intent ENQUEUED for the next poll; never fabricate success.
      held += 1;
    }
  }
  return { bound, held };
}

/** Reconcile open runs against their job (simulation) and ClearML tasks. */
export async function reconcileRuns(): Promise<{ checked: number; updated: number }> {
  const open = await db.select().from(runs).where(isNull(runs.terminal_at));
  let updated = 0;
  for (const run of open) {
    if (!run.job_id) continue;
    const [job] = await db.select().from(jobs).where(eq(jobs.id, run.job_id)).limit(1);
    if (!job) continue;
    // Runtime cap enforced by Ventero reconciliation (ClearML enqueue carries no
    // runtime limit field in this client): active ClearML runs past job
    // expiry are stopped and finalized TIMED_OUT with an explicit reason.
    if (
      run.execution_mode === 'clearml' &&
      run.task_id &&
      run.max_runtime_minutes !== null &&
      job.expires_at.getTime() < Date.now() &&
      !['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'INTERRUPTED', 'REJECTED'].includes(job.state)
    ) {
      try {
        await resolveClearMlConnection();
        await stopTask(run.task_id, getClearMLClient());
      } catch {
        // Remote stop failed; retry on a later reconciliation pass.
        continue;
      }
      let timedOutJob: JobRow = job as JobRow;
      try {
        if (
          ['WAITING_FOR_RESOURCES', 'QUEUED', 'STARTING', 'RUNNING'].includes(timedOutJob.state) &&
          timedOutJob.state !== 'TIMED_OUT'
        ) {
          timedOutJob = await transitionJob(timedOutJob, 'TIMED_OUT', {
            actor: 'scheduler',
            eventType: 'run.timeout',
            detail: { task_id: run.task_id },
          });
        }
      } catch {
        // Job transition race; reconcile next pass.
      }
      await finalizeRun(run, 'TIMED_OUT', {
        latest_issue: `Runtime cap exceeded (${run.max_runtime_minutes} minutes); stopped in ClearML.`,
        stage: 'timeout',
      });
      updated += 1;
      continue;
    }
    if (run.execution_mode === 'simulation') {
      if (['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'].includes(job.state)) {
        const metrics = await latestMetricsForJob(job.id);
        await finalizeRun(run, job.state as 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'TIMED_OUT', {
          metrics,
          latest_issue: job.state === 'COMPLETED' ? null : `Execution ${job.state.toLowerCase()}.`,
          attempt: job.attempts,
        });
        updated += 1;
      } else if (['STARTING', 'RUNNING'].includes(job.state) && ['PENDING', 'WAITING', 'QUEUED'].includes(run.execution_state)) {
        await db
          .update(runs)
          .set({ execution_state: job.state === 'RUNNING' ? 'RUNNING' : 'QUEUED', updated_at: new Date() })
          .where(eq(runs.id, run.id));
        if (job.state === 'RUNNING') await recordRunEvent(run.id, 'run.running', {});
        updated += 1;
      } else if (job.state === 'CANCELLING' && run.execution_state !== 'RUNNING') {
        // wait for executor acknowledgement
      }
    } else if (run.execution_mode === 'clearml' && run.task_id) {
      try {
        await resolveClearMlConnection();
        const task = await getTask(run.task_id, getClearMLClient());
        if (task) {
          if (task.status === 'in_progress' || task.status === 'running') {
            await db
              .update(runs)
              .set({ execution_state: 'RUNNING', updated_at: new Date() })
              .where(eq(runs.id, run.id));
          }
          const gpu = await gpuEvidenceForTask(task);
          if (gpu.clearml_worker && !gpu.gpu_uuids.length) {
            await recordRunEvent(run.id, 'run.assignment_evidence_incomplete', {
              task_id: task.id,
              worker: gpu.clearml_worker,
              reason: 'worker found but no approved GPU UUID inventory',
            });
          } else if (gpu.gpu_uuids.length) {
            await recordRunEvent(run.id, 'run.worker_assigned', {
              task_id: task.id,
              worker: gpu.clearml_worker,
              worker_name: gpu.worker_name,
              queue: gpu.queue,
              gpu_uuids: gpu.gpu_uuids,
              gpu_names: gpu.gpu_names,
            });
          }
          // Validated metrics are optional evidence: scalar endpoint first,
          // then the strict sandbox-smoke-v1 JSON log fallback. Provenance
          // mismatches reject the payload; missing metrics never block status.
          try {
            const profiles = await loadRunProfiles();
            const profile = profiles.find(
              (p) => p.name === run.profile_name && p.version === run.profile_version,
            );
            const validated = await readValidatedTaskMetrics(
              {
                taskId: task.id,
                runDisplayId: run.display_id,
                headSha: run.head_sha,
                repositoryId: run.repository_id,
                profileName: run.profile_name,
                profileVersion: run.profile_version,
                attemptMarker: run.attempt_marker ?? '',
                imageDigest: profile?.imageDigest ?? 'unknown',
                taskTags: task.tags ?? [],
              },
              getClearMLClient(),
            );
            if (validated.status === 'ok' && Object.keys(validated.metrics).length) {
              await recordRunMetric(run.id, validated.metrics);
            }
          } catch {
            // Metric ingestion must never block status reconciliation.
          }
          await applyClearMlRunStatus(run, task.status);
          // Incremental console-log delivery (cursor-based, redacted, bounded).
          // Log failures never block status reconciliation.
          try {
            await syncRunLogs(run);
          } catch {
            // ClearML log read failed; retry on a later pass.
          }
          updated += 1;
        }
      } catch {
        // ClearML down: hold state, never mark success.
      }
    }
  }
  return { checked: open.length, updated };
}

async function latestMetricsForJob(jobId: string): Promise<Record<string, number>> {
  const attempts = await db
    .select({ id: jobAttempts.id })
    .from(jobAttempts)
    .where(eq(jobAttempts.job_id, jobId));
  if (!attempts.length) return {};
  const ids = attempts.map((a) => a.id);
  const rows = await db
    .select({ metric: metricEvents.metric, value: metricEvents.value })
    .from(metricEvents)
    .where(inArray(metricEvents.attempt_id, ids));
  const out: Record<string, number> = {};
  for (const row of rows) {
    const n = Number(row.value);
    if (Number.isFinite(n)) out[row.metric] = n;
  }
  return out;
}


/**
 * Hook: when the simulation executor advances a job bound to a run, update the
 * run and enqueue its milestones through the outbox. Hard-fails silently only
 * for unbound jobs; a bound run's state is never fabricated.
 */
registerSimulationHook(async (jobId, state) => {
  const [run] = await db.select().from(runs).where(eq(runs.job_id, jobId)).limit(1);
  if (!run) return;
  if (state === 'STARTING' || state === 'RUNNING') {
    await db
      .update(runs)
      .set({ execution_state: 'RUNNING', updated_at: new Date() })
      .where(and(eq(runs.id, run.id), isNull(runs.terminal_at)));
    await recordRunEvent(run.id, 'run.running', { state });
    return;
  }
  if (state === 'COMPLETED' || state === 'FAILED' || state === 'TIMED_OUT' || state === 'CANCELLED') {
    const metrics = await latestMetricsForJob(jobId);
    await finalizeRun(run, state as 'COMPLETED' | 'FAILED' | 'TIMED_OUT' | 'CANCELLED', {
      metrics,
      latest_issue:
        state === 'COMPLETED'
          ? null
          : state === 'CANCELLED'
            ? 'Cancelled by request.'
            : `Execution ${state.toLowerCase()}.`,
      attempt: Math.max(1, run.result && typeof (run.result as Record<string, unknown>).attempt === 'number' ? Number((run.result as Record<string, unknown>).attempt) : 1),
    });
  }
});
