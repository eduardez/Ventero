/**
 * File: src/lib/server/discord/interactions.ts
 * Purpose: Signed HTTP interaction orchestrator: request validation, dedup,
 *          identity resolution via targeted guild member lookup, command
 *          handling (ping/whoami/templates/preview/help/submit/jobs/status/
 *          cancel/results/run/rerun) and component confirmation bound to one
 *          actor, guild, channel and expiry. All effects go through shared services.
 * Backlinks: src/routes/api/v1/discord/interactions/+server.ts,
 *            src/lib/server/discord/{config,commands,templates,projects,rest}.ts,
 *            src/lib/server/auth/discord.ts, docs/discord/comandos.md
 * Last: 2027-01-01
 */

import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';
import { db } from '$lib/server/db';
import {
  artifactReferences,
  auditEvents,
  discordComponents,
  discordInteractions,
  discordSubmissions,
  jobAttempts,
  jobs,
  metricEvents,
} from '$lib/db/schema';
import {
  DiscordConfigError,
  discordBotConfig,
  resolveEntitlements,
  type DiscordBotConfig,
  type DiscordEntitlements,
} from './config';
import { editInteractionOriginal, fetchGuildMember } from './rest';
import { loadProjects, projectsForRoles, channelAllowed, submissionsEnabled, type ProjectPolicy } from './projects';
import {
  defaultsForTemplate,
  getApprovedTemplate,
  listApprovedTemplates,
  previewTemplate,
  type PreviewResult,
} from './templates';
import { safeEqual } from './signature';
import type { Capability, JobState, Role } from '$lib/schemas/domain';
import { canTransition } from '$lib/schemas/domain';
import {
  approveJob,
  dispatchJob,
  getJobOr404,
  preflightDispatch,
  transitionJob,
  type JobRow,
} from '$lib/server/jobs/service';
import { admitJob, type AdmissionInput } from '$lib/server/jobs/admission';
import { parseManifest } from '$lib/server/jobs/manifest';
import { recordAudit } from '$lib/server/audit/record';
import { simulationEnabled } from '$lib/server/execution/mode';
import { scheduleSimulation, releaseJobResources } from '$lib/server/simulation';
import type { Principal } from '$lib/server/auth/session';
import { parsePrReference } from '$lib/server/runs/parse';
import { clampLogLines, readRunLogs } from '$lib/server/logs/read';
import { sanitizeForDiscord } from '$lib/server/logs/sanitize';
import { cancelRun, lookupRun, submitRun } from '$lib/server/runs/service';
import { runs } from '$lib/db/schema';
import { runtimeDiscordConfig } from '$lib/server/integrations/runtime';
import type { DiscordIntegrationConfig } from '$lib/server/integrations/types';

export const INTERACTION_TYPE = { PING: 1, APPLICATION_COMMAND: 2, MESSAGE_COMPONENT: 3 } as const;
export const CALLBACK_TYPE = { PONG: 1, CHANNEL_MESSAGE_WITH_SOURCE: 4, DEFERRED_CHANNEL_MESSAGE: 5, UPDATE_MESSAGE: 7 } as const;
export const EPHEMERAL = 64;

export interface InteractionOption {
  name: string;
  type: number;
  value?: string | number | boolean;
  options?: InteractionOption[];
}

export interface DiscordInteraction {
  id: string;
  application_id: string;
  type: number;
  token?: string;
  guild_id?: string;
  channel_id?: string;
  member?: { user?: { id?: string; username?: string }; roles?: string[] };
  user?: { id?: string; username?: string };
  data?: {
    name?: string;
    custom_id?: string;
    options?: InteractionOption[];
    component_type?: number;
  };
}

export interface InteractionResponseBody {
  type: number;
  data?: Record<string, unknown>;
  content?: string;
}

type InteractionConfig = DiscordBotConfig & { fetch?: typeof fetch };

interface ActorContext {
  userId: string;
  username: string;
  guildId: string;
  channelId: string;
  roles: string[];
  entitlements: DiscordEntitlements;
  config: InteractionConfig;
}

export interface InteractionDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const SUBMISSION_COMPONENT_TTL_MS = 10 * 60 * 1000;

function ephemeral(content: string): InteractionResponseBody {
  return { type: CALLBACK_TYPE.CHANNEL_MESSAGE_WITH_SOURCE, data: { content, flags: EPHEMERAL } };
}

function subcommand(data: DiscordInteraction['data']): { name: string; options: Record<string, string> } {
  const groups = data?.options ?? [];
  if (groups.some((g) => g.type === 1 && typeof g.name === 'string')) {
    for (const group of groups) {
      if (group.type === 1 && group.options !== undefined) {
        const name = group.name;
        const options: Record<string, string> = {};
        for (const opt of group.options ?? []) options[opt.name] = String(opt.value ?? '');
        return { name, options };
      }
    }
    for (const group of groups) {
      if (group.type === 1) {
        const name = group.name;
        const options: Record<string, string> = {};
        for (const opt of group.options ?? []) options[opt.name] = String(opt.value ?? '');
        return { name, options };
      }
    }
  }
  const name = groups[0]?.name ?? 'help';
  const options: Record<string, string> = {};
  for (const opt of groups[0]?.options ?? []) options[opt.name] = String(opt.value ?? '');
  return { name, options };
}

function parseParams(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  const out: Record<string, string> = {};
  for (const pair of raw.split(/[\s,]+/)) {
    if (!pair) continue;
    const idx = pair.indexOf('=');
    if (idx <= 0) {
      out[pair] = 'true';
      continue;
    }
    out[pair.slice(0, idx)] = pair.slice(idx + 1);
  }
  return out;
}

function canUseCommand(entitlements: DiscordEntitlements, command: string): boolean {
  switch (command) {
    case 'ping':
      return entitlements.has('admin') || entitlements.has('reviewer') || entitlements.has('researcher');
    case 'whoami':
    case 'help':
      return entitlements.has('admin') || entitlements.has('reviewer') || entitlements.has('researcher');
    case 'templates':
      return entitlements.has('admin') || entitlements.has('researcher');
    case 'preview':
      return entitlements.has('admin') || entitlements.has('researcher');
    case 'submit':
      return entitlements.has('admin') || entitlements.has('researcher');
    case 'jobs':
    case 'status':
    case 'cancel':
    case 'results':
    case 'run':
    case 'rerun':
    case 'queues':
    case 'logs':
      return entitlements.has('admin') || entitlements.has('reviewer') || entitlements.has('researcher');
    default:
      return false;
  }
}

/** Map a Discord principal to a Ventero Principal for shared services. */
function principalFor(actor: ActorContext): Principal {
  return {
    userId: actor.userId,
    username: actor.username,
    role: actor.entitlements.primary,
    roles: actor.entitlements.roles,
    roleIds: actor.roles,
    guildId: actor.guildId,
  };
}

async function liveMemberRoles(actor: ActorContext): Promise<string[] | null> {
  try {
    const member = await fetchGuildMember(actor.config.botToken, actor.guildId, actor.userId, actor.config.fetch);
    return member.roles;
  } catch {
    return null;
  }
}

interface Deps {
  now: () => number;
  fetchImpl?: typeof fetch;
}

async function resolveActor(interaction: DiscordInteraction, config: InteractionConfig): Promise<ActorContext> {
  const userId = interaction.member?.user?.id ?? interaction.user?.id ?? '';
  const guildId = interaction.guild_id ?? '';
  const channelId = interaction.channel_id ?? '';
  if (!userId) throw new Error('interaction missing actor');
  if (guildId !== config.guildId) throw new Error('interaction guild is not the configured DEV guild');
  if (!config.allowedChannelIds.includes(channelId)) {
    // Run threads are bound by stored run rows; never a general channel expansion.
    const [bound] = await db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.thread_id, channelId), eq(runs.guild_id, guildId)))
      .limit(1);
    if (!bound) throw new Error('interaction channel is not allow-listed');
  }
  const roles = Array.isArray(interaction.member?.roles) ? interaction.member.roles : [];
  const entitlements = resolveEntitlements(roles, discordOAuthRoleMap());
  if (!entitlements.roles.length) throw new Error('actor has no mapped Ventero role');
  return {
    userId,
    username: interaction.member?.user?.username ?? interaction.user?.username ?? userId,
    guildId,
    channelId,
    roles,
    entitlements,
    config,
  };
}

/** Role map comes from the DEV OAuth env; kept in one place. */
function discordOAuthRoleMap(): Record<string, Role> {
  const map: Record<string, Role> = {};
  const entries: Array<[string, Role]> = [
    ['DISCORD_ROLE_ADMIN', 'admin'],
    ['DISCORD_ROLE_REVIEWER', 'reviewer'],
    ['DISCORD_ROLE_RESEARCHER', 'researcher'],
  ];
  for (const [key, role] of entries) {
    const value = process.env[key]?.trim();
    if (value) map[value] = role;
  }
  return map;
}

function previewSummary(preview: PreviewResult, project: ProjectPolicy): string {
  const lines = [
    `**Preview — ${preview.template.name}@${preview.template.version}** (project \`${project.id}\`)`,
    `- Manifest: \`${preview.manifest_hash || 'invalid'}\``,
    `- Image: \`${preview.manifest.image}\``,
    `- Dataset: \`${preview.manifest.dataset ?? 'none'}\``,
    `- Resources: cpu ${preview.manifest.resources.cpu}, ram ${preview.manifest.resources.ram_gb} GB, gpu ${preview.manifest.resources.gpu}`,
    `- Max runtime: ${preview.manifest.max_runtime_minutes} min (project limit ${project.maxRuntimeMinutes} min)`,
    `- Params: \`${JSON.stringify(preview.manifest.params)}\``,
    `- Trust profile: \`${preview.trust_profile}\` · VRAM ${preview.vram_gb_required} GB`,
    `- Quota: ${preview.quota.active_jobs}/${preview.quota.max_active_jobs} active (${preview.quota.outcome})`,
    `- Scheduling: ${preview.scheduling.outcome}${preview.scheduling.worker_name ? ` → \`${preview.scheduling.worker_name}\`` : ''} (${preview.scheduling.reason})`,
    preview.issues.length ? `- Issues: ${preview.issues.join('; ')}` : '- Issues: none',
    '_No reservation, no job, no external execution. Preview only._',
  ];
  return lines.join('\n');
}

async function submitPreview(actor: ActorContext, interaction: DiscordInteraction, options: Record<string, string>, deps: Deps): Promise<InteractionResponseBody> {
  if (!actor.entitlements.canSubmitResearch() && !actor.entitlements.has('admin')) {
    return ephemeral('You need the researcher (or admin) role to preview submissions.');
  }
  if (!(await submissionsEnabled(actor.config.submissionsEnabled))) {
    return ephemeral('Research submissions are currently disabled. Status and cancel remain available.');
  }
  if (!simulationEnabled()) {
    return ephemeral('This DEV environment is not running the simulation backend; submissions are closed.');
  }
  const projects = projectsForRoles(await loadProjects(), actor.entitlements.roles);
  const requestedProject = options.project?.trim() || projects[0]?.id || '';
  const project = projects.find((p) => p.id === requestedProject);
  if (!project) return ephemeral(projects.length ? `Project \`${requestedProject}\` is not available to your role.` : 'No project policy is configured for your roles.');
  if (!channelAllowed(project, actor.channelId)) {
    return ephemeral('This channel is not allowed for that project. Use the project research channel.');
  }
  const templateName = options.template?.trim() || project.templates[0] || '';
  if (!templateName || !project.templates.includes(templateName)) {
    return ephemeral(`Template \`${templateName || '(none)'}\` is not enabled for project \`${project.id}\`.`);
  }
  const version = project.templateVersions[templateName];
  if (!version) return ephemeral(`Template \`${templateName}\` has no approved version configured for project \`${project.id}\`.`);
  const templateVersion = await getApprovedTemplate(templateName, version);
  const defaults = defaultsForTemplate(templateVersion);
  if (defaults.dataset && !project.datasets.includes(defaults.dataset)) {
    return ephemeral(`Dataset \`${defaults.dataset}\` is not allowed for project \`${project.id}\`.`);
  }
  const activeJobs = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(jobs)
    .where(and(eq(jobs.owner_discord_user_id, actor.userId), or(eq(jobs.state, 'PENDING_REVIEW'), eq(jobs.state, 'VALIDATING'), eq(jobs.state, 'APPROVED'), eq(jobs.state, 'WAITING_FOR_RESOURCES'), eq(jobs.state, 'QUEUED'), eq(jobs.state, 'STARTING'), eq(jobs.state, 'RUNNING'))))
    .then((rows) => rows[0]?.count ?? 0);
  if (activeJobs >= project.maxActiveJobs) {
    return ephemeral(`Quota exceeded: you already have ${activeJobs} active job(s) in project \`${project.id}\` (max ${project.maxActiveJobs}).`);
  }
  const preview = await previewTemplate({
    template: templateVersion,
    defaults,
    overrides: parseParams(options.params),
    ownerId: actor.userId,
    project: project.id,
    activeJobs,
    maxActiveJobs: project.maxActiveJobs,
    maxRuntimeMinutes: project.maxRuntimeMinutes,
  });
  const hardIssues = preview.issues.filter((i) => !i.startsWith('max_runtime_minutes clamped'));
  if (hardIssues.length) {
    return ephemeral(`Preview has issues:\n${hardIssues.map((i) => `- ${i}`).join('\n')}`);
  }
  const summaryHash = preview.manifest_hash;
  const now = new Date(deps.now());
  const [submission] = await db
    .insert(discordSubmissions)
    .values({
      actor_id: actor.userId,
      guild_id: actor.guildId,
      channel_id: actor.channelId,
      project: project.id,
      template: templateVersion.name,
      template_version: templateVersion.version,
      summary_hash: summaryHash,
      state: 'previewed',
      created_at: now,
      updated_at: now,
    })
    .returning({ id: discordSubmissions.id });
  const expiresAt = new Date(now.getTime() + SUBMISSION_COMPONENT_TTL_MS);
  const [component] = await db
    .insert(discordComponents)
    .values({
      action: 'submit:confirm',
      actor_id: actor.userId,
      guild_id: actor.guildId,
      channel_id: actor.channelId,
      project: project.id,
      version: templateVersion.version,
      payload: { submission_id: submission.id, template: templateVersion.name, params: preview.manifest.params, manifest: preview.manifest, summary_hash: summaryHash },
      created_at: now,
      expires_at: expiresAt,
    })
    .returning({ id: discordComponents.id });
  // Discord custom_id max 100 chars: short DB reference only.
  const confirmId = `ventero:confirm:${component.id}`;
  const discardId = `ventero:discard:${component.id}`;
  const content = `${previewSummary(preview, project)}\n\nStop calling the preview. Confirm creates exactly one job (simulation). This confirmation expires <t:${Math.floor(expiresAt.getTime() / 1000)}:R>.`;
  return {
    type: CALLBACK_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      content,
      flags: EPHEMERAL,
      components: [
        {
          type: 1,
          components: [
            { type: 2, style: 1, label: 'Confirm submission', custom_id: confirmId },
            { type: 2, style: 2, label: 'Discard', custom_id: discardId },
          ],
        },
      ],
    },
  };
}

function formatJobLine(row: JobRow): string {
  return `\`${row.display_id}\` — ${row.state} · \`${row.project}\` · ${row.kind} · ${row.repo}@${row.commit_sha}`;
}

async function resolveOwnedJob(actor: ActorContext, ref: string): Promise<JobRow | null> {
  const cleaned = ref.trim();
  if (!cleaned) return null;
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleaned);
  const [row] = await db
    .select()
    .from(jobs)
    .where(and(or(isUuid ? eq(jobs.id, cleaned) : eq(jobs.display_id, cleaned)), eq(jobs.owner_discord_user_id, actor.userId)))
    .limit(1);
  return row ?? null;
}

async function cancelOwnedJob(actor: ActorContext, row: JobRow): Promise<string> {
  const current = row.state as JobState;
  if (current === 'CANCELLED') return `\`${row.display_id}\` is already cancelled.`;
  if (current === 'CANCELLING') return `\`${row.display_id}\` is already cancelling.`;
  if (['COMPLETED', 'FAILED', 'TIMED_OUT', 'REJECTED', 'INTERRUPTED'].includes(current)) {
    return `\`${row.display_id}\` is terminal (${current}) and cannot be cancelled.`;
  }
  if (actor.userId !== row.owner_discord_user_id && !actor.entitlements.has('admin')) {
    return 'You can only cancel jobs you own.';
  }
  if (!canTransition(current, 'CANCELLED')) {
    return `\`${row.display_id}\` cannot be transitioned from ${current}.`;
  }
  if (['RUNNING', 'STARTING', 'QUEUED'].includes(current)) {
    const pending = await transitionJob(row, 'CANCELLING', { actor: actor.userId, eventType: 'job.cancel' });
    if (simulationEnabled()) scheduleSimulation(row.id);
    return `Cancellation requested for \`${row.display_id}\`: state is \`${pending.state}\` until the executor acknowledges.`;
  }
  const cancelled = await transitionJob(row, 'CANCELLED', { actor: actor.userId, eventType: 'job.cancel' });
  await releaseJobResources(row.id, 'cancelled');
  return `\`${row.display_id}\` is now \`${cancelled.state}\`.`;
}

function artifactAllowedUri(uri: string): boolean {
  if (uri.startsWith('data:')) return true;
  if (uri.startsWith('http://') || uri.startsWith('https://')) {
    try {
      const url = new URL(uri);
      return !['localhost', '127.0.0.1', '::1'].includes(url.hostname);
    } catch {
      return false;
    }
  }
  return false;
}


const globalRunWork = globalThis as unknown as {
  __venteroRunWork?: Set<Promise<void>>;
};
function runWorkSet(): Set<Promise<void>> {
  if (!globalRunWork.__venteroRunWork) globalRunWork.__venteroRunWork = new Set();
  return globalRunWork.__venteroRunWork;
}

/** Await all background `/ventero run|rerun` work started in this process (tests). */
export async function waitForRunWork(): Promise<void> {
  while (runWorkSet().size) {
    await Promise.allSettled([...runWorkSet()]);
  }
}

function actorForRun(actor: ActorContext) {
  return {
    userId: actor.userId,
    roles: actor.entitlements.roles,
    guildId: actor.guildId,
    channelId: actor.channelId,
  };
}

function deferred(
  work: () => Promise<string>,
  followUp: { applicationId: string; token: string; fetchImpl?: typeof fetch } | null,
): InteractionResponseBody {
  const promise = (async () => {
    let message = 'Ventero could not complete that run request. No action was taken.';
    try {
      message = await work();
    } catch (e) {
      message = `Ventero run request failed: ${e instanceof Error ? e.message : 'unexpected error'}. No action was taken unless a run was already admitted.`;
    }
    if (followUp) {
      await editInteractionOriginal(followUp.applicationId, followUp.token, message, followUp.fetchImpl).catch(() => undefined);
    }
    return message;
  })().then(() => undefined);
  runWorkSet().add(promise);
  promise.finally(() => runWorkSet().delete(promise));
  return { type: CALLBACK_TYPE.DEFERRED_CHANNEL_MESSAGE, data: { flags: EPHEMERAL } };
}

function formatHardwareRequirements(value: Record<string, unknown>): string {
  const entries = Object.entries(value ?? {});
  if (!entries.length) return 'not specified';
  return entries.map(([key, val]) => `${key}=${typeof val === 'string' ? val : JSON.stringify(val)}`).join(', ');
}

function queueOperationalDescription(present: boolean, enabled: boolean): string {
  if (!present) return 'STALE';
  if (!enabled) return 'DISABLED';
  return 'CONNECTED';
}

/** `/ventero queues`: only queues bound to the requester's project and roles. */
async function handleQueuesCommand(actor: ActorContext): Promise<InteractionResponseBody> {
  const { matchRunProject } = await import('$lib/server/runs/config');
  const binding = await matchRunProject(actor.guildId, actor.channelId);
  if (!binding) {
    return ephemeral('This channel is not bound to an approved Ventero run project.');
  }
  const { listQueuePoliciesWithStats, queueTaskCountsByName, normalizeBindings } = await import(
    '$lib/server/queues/catalog'
  );
  const queues = (
    await listQueuePoliciesWithStats({ project: binding.project, roles: actor.entitlements.roles })
  ).filter((item) => item.enabled && item.present_in_catalog);
  if (!queues.length) {
    return ephemeral(
      `No ClearML queue is authorized for project \`${binding.project}\` and your role. Queue selection is never substituted; ask an operator to review the queue catalog.`,
    );
  }
  const counts = await queueTaskCountsByName();
  const lines = [`**Authorized queues for \`${binding.project}\`**`];
  for (const item of queues) {
    const pending =
      counts && typeof counts[item.queue_name] === 'number' ? String(counts[item.queue_name]) : 'desconocido';
    const restrictions = normalizeBindings(item.project_bindings)
      .filter((b) => b.project === binding.project)
      .map((b) => b.roles.join('/'))
      .join(', ');
    const operational =
      counts && typeof counts[item.queue_name] === 'number'
        ? item.workers_available > 0
          ? 'available'
          : 'no available workers'
        : 'desconocido';
    lines.push(
      [
        `\n**\`${item.queue_name}\`** — ${queueOperationalDescription(item.present_in_catalog, item.enabled)}`,
        `- Operational state: ${operational}`,
        `- Description: ${item.description || 'not specified'}`,
        `- Hardware requirements: ${formatHardwareRequirements(item.hardware_requirements)}`,
        `- Eligible and available workers: ${item.workers_available}`,
        `- Pending tasks: ${pending}`,
        `- Access restrictions: project \`${binding.project}\` roles \`${restrictions || 'none'}\``,
      ].join('\n'),
    );
  }
  return ephemeral(lines.join('\n'));
}

async function handleRunCommand(
  actor: ActorContext,
  interaction: DiscordInteraction,
  options: Record<string, string>,
  deps: Deps,
): Promise<InteractionResponseBody> {
  const rawRef = (options.pr ?? '').trim();
  // Resolve configured project BEFORE parsing so examples and repo scope are local.
  const { matchRunProject } = await import('$lib/server/runs/config');
  const binding = await matchRunProject(actor.guildId, actor.channelId);
  if (!binding) return ephemeral('This channel is not bound to an approved Ventero run project. No run was created.');
  const parsed = parsePrReference(rawRef, binding.repo);
  if (!parsed.ok) return ephemeral(parsed.reason);
  if (!(await submissionsEnabled(actor.config.submissionsEnabled))) {
    return ephemeral('Research submissions are currently disabled. No run was created.');
  }
  const token = interaction.token;
  return deferred(async () => {
    const outcome = await submitRun({
      actor: actorForRun(actor),
      prNumber: parsed.number,
      repo: parsed.repo,
      interactionId: interaction.id,
      deps: { fetchImpl: deps.fetchImpl },
    });
    return outcome.message;
  }, token ? { applicationId: interaction.application_id, token, fetchImpl: deps.fetchImpl } : null);
}

async function handleRunStatus(actor: ActorContext, rawRun: string): Promise<InteractionResponseBody> {
  const run = await visibleRun(actor, rawRun);
  if (!run) return ephemeral('No such run for your project. Cross-project access is denied.');
  const lines = [
    `**Run \`${run.display_id}\`**`,
    `- PR: \`${run.repo}#${run.pr_number}\` @ \`${run.head_sha.slice(0, 7)}\``,
    `- State: \`${run.execution_state}\` (admission \`${run.admission_state}\`)`,
    `- Profile: \`${run.profile_name}@${run.profile_version}\` · mode \`${run.execution_mode}\``,
    run.thread_id ? `- Thread: <#${run.thread_id}>` : '- Thread: not created yet',
    run.reason ? `- Latest issue: ${run.reason.slice(0, 300)}` : '- Latest issue: none',
  ];
  return ephemeral(lines.join('\n'));
}

/**
 * `/ventero logs run:<id> [lines]`: visible-run gate then last N sanitized log
 * lines (default 25, max 100). Live ClearML tail falls back to the stored
 * excerpt; never exposes more than 100 lines inline.
 */
async function handleRunLogs(
  actor: ActorContext,
  rawRun: string,
  rawLines: string | undefined,
  deps: Deps,
): Promise<InteractionResponseBody> {
  const run = await visibleRun(actor, rawRun);
  if (!run) return ephemeral('No such run for your project. Cross-project access is denied.');
  const lines = clampLogLines(rawLines);
  let read: Awaited<ReturnType<typeof readRunLogs>>;
  try {
    read = await readRunLogs(run, lines, { fetchImpl: deps.fetchImpl });
  } catch {
    return ephemeral(`Could not read logs for \`${run.display_id}\` right now. Fail-closed; try again later.`);
  }
  if (!read.lines.length) {
    return ephemeral(`No console log lines recorded yet for \`${run.display_id}\` (\`${run.execution_state}\`).`);
  }
  const safe = read.lines.slice(-lines).map((line) => sanitizeForDiscord(line, 180));
  const body = safe.join('\n');
  const header = `**Run \`${run.display_id}\` · \`${run.execution_state}\` · last ${safe.length} log line(s)**`;
  const preview = `${header}\n\`\`\`text\n${body}\n\`\`\``;
  const footer = `\nSource: ${read.source}. Redaction is best-effort; full logs stay in ClearML.`;
  const content = preview.length + footer.length > 1900
    ? `${preview.slice(0, 1880 - footer.length)}\n…\n(truncated; use lines: to narrow)\`\`\``.slice(0, 1900)
    : preview + footer;
  return ephemeral(content);
}

/** A run is visible to its requester, project members standing in the bound channel or run thread, and admins. */
async function visibleRun(actor: ActorContext, rawRun: string) {
  const run = await lookupRun(rawRun);
  if (!run) return null;
  if (run.guild_id !== actor.guildId) return null;
  if (actor.entitlements.has('admin')) return run;
  if (run.requester_id === actor.userId) return run;
  if (run.thread_id && actor.channelId === run.thread_id) return run;
  const binding = await db
    .select({ id: runs.id })
    .from(runs)
    .where(eq(runs.id, run.id))
    .limit(1);
  if (!binding.length) return null;
  // Only project role/channel members see the run when standing in the bound channel.
  const { matchRunProject } = await import('$lib/server/runs/config');
  const project = await matchRunProject(actor.guildId, actor.channelId);
  if (!project || project.project !== run.project) return null;
  if (!project.allowedRoles.some((r) => actor.entitlements.roles.includes(r))) return null;
  return run;
}

async function handleRunCancel(
  actor: ActorContext,
  interaction: DiscordInteraction,
  rawRun: string,
  deps: Deps,
): Promise<InteractionResponseBody> {
  const run = await visibleRun(actor, rawRun);
  if (!run) return ephemeral('No such run for your project. Cross-project access is denied.');
  const confirm = confirmCancelId(run);
  const [component] = await db
    .insert(discordComponents)
    .values({
      action: 'run:cancel',
      actor_id: actor.userId,
      guild_id: actor.guildId,
      channel_id: actor.channelId,
      project: run.project,
      version: '1',
      payload: { run_id: run.display_id },
      created_at: new Date(deps.now()),
      expires_at: new Date(deps.now() + SUBMISSION_COMPONENT_TTL_MS),
    })
    .returning({ id: discordComponents.id });
  return {
    type: CALLBACK_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      content: `Confirm cancellation of \`${run.display_id}\` (state \`${run.execution_state}\`). Cancellation is recorded immediately and becomes \`CANCELLED\` only after the executor confirms.`,
      flags: EPHEMERAL,
      components: [
        {
          type: 1,
          components: [
            { type: 2, style: 4, label: 'Confirm cancel run', custom_id: `ventero:runcancel:${component.id}` },
            { type: 2, style: 2, label: 'Keep running', custom_id: 'ventero:discard:noop' },
          ],
        },
      ],
    },
  };
}

function confirmCancelId(run: { id: string }): string {
  return `ventero:runcancel:${run.id}`;
}

async function handleRunRerun(
  actor: ActorContext,
  interaction: DiscordInteraction,
  options: Record<string, string>,
  deps: Deps,
): Promise<InteractionResponseBody> {
  if (!actor.entitlements.canSubmitResearch() && !actor.entitlements.has('admin')) {
    return ephemeral('Your Discord role does not allow research runs.');
  }
  const run = await visibleRun(actor, options.run ?? '');
  if (!run) return ephemeral('No such run for your project. Cross-project access is denied.');
  const [component] = await db
    .insert(discordComponents)
    .values({
      action: 'run:rerun',
      actor_id: actor.userId,
      guild_id: actor.guildId,
      channel_id: actor.channelId,
      project: run.project,
      version: '1',
      payload: { run_id: run.display_id, repo: run.repo, pr_number: run.pr_number },
      created_at: new Date(deps.now()),
      expires_at: new Date(deps.now() + SUBMISSION_COMPONENT_TTL_MS),
    })
    .returning({ id: discordComponents.id });
  return {
    type: CALLBACK_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      content: `Confirm deliberate rerun of \`${run.display_id}\` (PR #${run.pr_number} @ ${run.head_sha.slice(0, 7)}). A rerun creates a new run, attempt, comment and thread linked to the original.`,
      flags: EPHEMERAL,
      components: [
        {
          type: 1,
          components: [
            { type: 2, style: 1, label: 'Confirm rerun', custom_id: `ventero:runrerun:${component.id}` },
            { type: 2, style: 2, label: 'Discard', custom_id: 'ventero:discard:noop' },
          ],
        },
      ],
    },
  };
}

export async function handleCommand(interaction: DiscordInteraction, actor: ActorContext, deps: Deps): Promise<InteractionResponseBody> {
  const { name, options } = subcommand(interaction.data);
  if (!canUseCommand(actor.entitlements, name)) {
    return ephemeral('Your Discord role does not grant access to this Ventero command.');
  }
  if (name === 'ping') return ephemeral('pong — Ventero signed interactions reachable.');
  if (name === 'help') {
    const lines = [
      '**Ventero commands**',
      '`/ventero ping` — reachability check',
      '`/ventero whoami` — resolved Ventero identity and roles',
      '`/ventero templates` — approved templates',
      '`/ventero preview template:<name> params:"key=value"` — dry-run preview, no reservations',
      '`/ventero submit template:<name> params:"key=value"` — preview + confirm button (simulation DEV only)',
      '`/ventero jobs [state]` — your recent jobs',
      '`/ventero status job:CL-000001` — job status',
      '`/ventero cancel job:CL-000001` — cancel a job you own',
      '`/ventero results job:CL-000001` — metrics and artifact summary',
      '`/ventero run pr:12` — run the approved profile for a PR (also `#12`, `PR12`, `owner/repo#12`, PR URL)',
      '`/ventero status run:V-1042` — PR run status',
      '`/ventero cancel run:V-1042` — cancel a PR run (requester or operator)',
      '`/ventero rerun run:V-1042` — deliberate rerun after confirmation',
      '`/ventero logs run:V-1042 [lines:25]` — last sanitized console log lines (max 100)',
      '`/ventero queues` — ClearML queues authorized for you in this channel project',
    ];
    return ephemeral(lines.join('\n'));
  }
  if (name === 'whoami') {
    return ephemeral(
      [
        `**Ventero identity**`,
        `- Discord user: \`${actor.userId}\``,
        `- Guild: \`${actor.guildId}\``,
        `- Mapped roles: ${actor.entitlements.roles.length ? actor.entitlements.roles.map((r) => `\`${r}\``).join(', ') : 'none'}`,
        `- Primary role: \`${actor.entitlements.primary}\``,
        `- Can submit research: ${actor.entitlements.canSubmitResearch() ? 'yes' : 'no'}`,
      ].join('\n'),
    );
  }
  if (name === 'templates') {
    const projects = projectsForRoles(await loadProjects(), actor.entitlements.roles);
    const rows = await listApprovedTemplates();
    const allowedNames = new Set(projects.flatMap((p) => p.templates));
    const lines = rows.map((t) => {
      const marked = allowedNames.has(t.name) ? '' : ' _(not enabled for your projects)_';
      return `- \`${t.name}@${t.version}\` — digest \`${t.image_digest.slice(0, 19)}…\`${marked}`;
    });
    return ephemeral(lines.length ? `**Approved templates**\n${lines.join('\n')}` : 'No approved templates.');
  }
  if (name === 'preview') {
    const projects = projectsForRoles(await loadProjects(), actor.entitlements.roles);
    const project = projects[0];
    if (!project) return ephemeral('No project is available to your roles.');
    const templateName = options.template?.trim() || project.templates[0] || '';
    if (!templateName || !project.templates.includes(templateName)) {
      return ephemeral(`Template \`${templateName || '(none)'}\` is not enabled for project \`${project.id}\`.`);
    }
    const version = project.templateVersions[templateName];
    if (!version) return ephemeral(`Template \`${templateName}\` has no approved version configured for project \`${project.id}\`.`);
    const template = await getApprovedTemplate(templateName, version);
    const defaults = defaultsForTemplate(template);
    const preview = await previewTemplate({
      template,
      defaults,
      overrides: parseParams(options.params),
      ownerId: actor.userId,
      project: project.id,
      activeJobs: 0,
      maxActiveJobs: project.maxActiveJobs,
      maxRuntimeMinutes: project.maxRuntimeMinutes,
    });
    if (preview.issues.some((i) => !i.startsWith('max_runtime_minutes clamped'))) {
      // Hard validation issues reject the preview; clamp notice is informational.
      const hard = preview.issues.filter((i) => !i.startsWith('max_runtime_minutes clamped'));
      if (hard.length) return ephemeral(`Preview rejected:\n${hard.map((i) => `- ${i}`).join('\n')}`);
    }
    return ephemeral(previewSummary(preview, project));
  }
  if (name === 'queues') return handleQueuesCommand(actor);
  if (name === 'run') return handleRunCommand(actor, interaction, options, deps);
  if (name === 'status' && options.run) return handleRunStatus(actor, options.run);
  if (name === 'logs' && options.run) return handleRunLogs(actor, options.run, options.lines, deps);
  if (name === 'cancel' && options.run) return handleRunCancel(actor, interaction, options.run, deps);
  if (name === 'rerun') return handleRunRerun(actor, interaction, options, deps);
  if (name === 'submit') return submitPreview(actor, interaction, options, deps);
  if (name === 'jobs') {
    const state = options.state?.trim();
    const conditions = [eq(jobs.owner_discord_user_id, actor.userId)];
    if (state) conditions.push(eq(jobs.state, state));
    const rows = await db
      .select()
      .from(jobs)
      .where(and(...conditions))
      .orderBy(desc(jobs.created_at))
      .limit(10);
    if (!rows.length) return ephemeral('You have no jobs in that view.');
    return ephemeral(`**Your jobs**\n${rows.map(formatJobLine).join('\n')}`);
  }
  if (name === 'status') {
    const row = await resolveOwnedJob(actor, options.job ?? '');
    if (!row) return ephemeral('No such job for your account. Cross-user access is denied.');
    return ephemeral(
      [
        `**Job \`${row.display_id}\`**`,
        `- State: \`${row.state}\``,
        `- Project: \`${row.project}\` · origin \`${row.origin}\` · env \`${row.environment}\` · official ${row.official}`,
        `- Repo: \`${row.repo}@${row.commit_sha}\``,
        `- Kind: \`${row.kind}\` · trust \`${row.trust_profile}\``,
        `- Attempts: ${row.attempts}`,
        `- Created: ${row.created_at.toISOString()}`,
      ].join('\n'),
    );
  }
  if (name === 'cancel') {
    const row = await resolveOwnedJob(actor, options.job ?? '');
    if (!row) return ephemeral('No such job for your account. Cross-user access is denied.');
    return ephemeral(await cancelOwnedJob(actor, row));
  }
  if (name === 'results') {
    const row = await resolveOwnedJob(actor, options.job ?? '');
    if (!row) return ephemeral('No such job for your account. Cross-user access is denied.');
    const artifacts = await db.select().from(artifactReferences).where(eq(artifactReferences.job_id, row.id));
    const officialArtifacts = artifacts.filter((a) => a.kind !== 'log' && artifactAllowedUri(a.uri));
    const lines = [
      `**Results for \`${row.display_id}\`** (state \`${row.state}\`)`,
      `- Artifacts: ${officialArtifacts.length ? officialArtifacts.map((a) => `${a.name} (${a.kind}, ${a.size_bytes} B)`).join('; ') : 'none yet'}`,
      '- Access is limited to artifacts owned by this job; no hostnames, volunteer IDs or internal URLs are shown here.',
    ];
    const attempts = await db.select({ id: jobAttempts.id }).from(jobAttempts).where(eq(jobAttempts.job_id, row.id)).limit(4);
    if (attempts.length) {
      const ids = attempts.map((a) => a.id);
      const metricRows = await db
        .select()
        .from(metricEvents)
        .where(sql`${metricEvents.attempt_id} in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`)
        .limit(20);
      if (metricRows.length) {
        const preview = metricRows.slice(0, 6).map((m) => `${m.metric}${m.split ? `/${m.split}` : ''}=${m.value}`);
        lines.push(`- Metrics (sample): ${preview.join(', ')}`);
      }
    }
    return ephemeral(lines.join('\n'));
  }
  return ephemeral('Unknown command. Try `/ventero help`.');
}

function componentIdFrom(customId: string): { action: string; id: string } | null {
  const parts = customId.split(':');
  if (parts.length !== 3 || parts[0] !== 'ventero') return null;
  if (!['confirm', 'discard', 'runcancel', 'runrerun'].includes(parts[1])) return null;
  if (parts[2] === 'noop') return null;
  return { action: parts[1], id: parts[2] };
}

export async function handleComponent(interaction: DiscordInteraction, actor: ActorContext, deps: Deps): Promise<InteractionResponseBody> {
  if ((interaction.data?.custom_id ?? '') === 'ventero:discard:noop') {
    return {
      type: CALLBACK_TYPE.UPDATE_MESSAGE,
      data: { content: 'No changes were made.', components: [] },
    };
  }
  const parsed = componentIdFrom(interaction.data?.custom_id ?? '');
  if (!parsed) return ephemeral('This interaction is no longer valid.');
  const [component] = await db
    .select()
    .from(discordComponents)
    .where(eq(discordComponents.id, parsed.id))
    .limit(1);
  if (!component) return ephemeral('This confirmation is unknown or was already removed.');
  if (component.actor_id !== actor.userId) return ephemeral('This confirmation belongs to another user.');
  if (component.guild_id !== actor.guildId || component.channel_id !== actor.channelId) {
    return ephemeral('This confirmation is bound to a different guild or channel.');
  }
  const now = deps.now();
  if (component.expires_at.getTime() <= now) return ephemeral('This confirmation has expired. Run the command again.');
  if (component.consumed_at) return ephemeral('This confirmation was already processed; no second action is taken.');
  if (parsed.action === 'runcancel' || parsed.action === 'runrerun') {
    const expected = parsed.action === 'runcancel' ? 'run:cancel' : 'run:rerun';
    if (component.action !== expected) return ephemeral('This confirmation does not match the requested action.');
    const [claimed] = await db
      .update(discordComponents)
      .set({ consumed_at: new Date(now), consumed_by_interaction: interaction.id })
      .where(and(eq(discordComponents.id, component.id), isNull(discordComponents.consumed_at)))
      .returning();
    if (!claimed) return ephemeral('This confirmation was already processed; no second action is taken.');
    const payload = (component.payload ?? {}) as Record<string, unknown>;
    const display = typeof payload.run_id === 'string' ? payload.run_id : '';
    if (!display) return ephemeral('Run reference is missing.');
    const liveRoles = await liveMemberRoles(actor);
    if (!liveRoles) return ephemeral('Could not verify your Discord roles right now. Fail-closed: no action taken.');
    const liveEntitlements = resolveEntitlements(liveRoles, discordOAuthRoleMap());
    const runActor = { userId: actor.userId, roles: liveEntitlements.roles, guildId: actor.guildId, channelId: actor.channelId };
    if (parsed.action === 'runcancel') {
      const result = await cancelRun({ actor: runActor, displayId: display, operator: liveEntitlements.has('admin'), fetchImpl: deps.fetchImpl });
      return ephemeral(result.message);
    }
    const run = await lookupRun(display);
    if (!run) return ephemeral('Run no longer exists in this project.');
    if (run.project !== component.project) return ephemeral('Run is not in this project.');
    const token = interaction.token;
    return deferred(async () => {
      const outcome = await submitRun({
        actor: runActor,
        prNumber: run.pr_number,
        repo: run.repo,
        interactionId: interaction.id,
        priorRunDisplayId: run.display_id,
        rerun: true,
        deps: { fetchImpl: deps.fetchImpl },
      });
      return outcome.message;
    }, token ? { applicationId: interaction.application_id, token, fetchImpl: deps.fetchImpl } : null);
  }
  if (component.action !== `submit:${parsed.action}`) return ephemeral('This confirmation does not match the requested action.');

  const fraudCheck = await db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(discordComponents)
      .set({ consumed_at: new Date(now), consumed_by_interaction: interaction.id })
      .where(and(eq(discordComponents.id, component.id), isNull(discordComponents.consumed_at)))
      .returning();
    if (!claimed) return { claimed: false as const };
    return { claimed: true as const };
  });
  if (!fraudCheck.claimed) return ephemeral('This confirmation was already processed; no second job is created.');

  if (parsed.action === 'discard') {
    return {
      type: CALLBACK_TYPE.UPDATE_MESSAGE,
      data: { content: 'Submission discarded. No job was created.', components: [] },
    };
  }

  // Live role revalidation at confirmation: role removal after preview denies launch.
  const liveRoles = await liveMemberRoles(actor);
  if (!liveRoles) {
    return ephemeral('Could not verify your Discord roles right now. Fail-closed: no job created.');
  }
  const liveEntitlements = resolveEntitlements(liveRoles, discordOAuthRoleMap());
  if (!liveEntitlements.canSubmitResearch() && !liveEntitlements.has('admin')) {
    return ephemeral('Your Discord role no longer allows research submissions. No job was created.');
  }
  if (!(await submissionsEnabled(actor.config.submissionsEnabled))) {
    return ephemeral('Research submissions were disabled in the meantime. No job was created.');
  }
  if (!simulationEnabled()) {
    return ephemeral('Simulation backend is disabled in this environment. No job was created.');
  }
  const payload = (component.payload ?? {}) as Record<string, unknown>;
  const submissionId = typeof payload.submission_id === 'string' ? payload.submission_id : '';
  const templateName = typeof payload.template === 'string' ? payload.template : '';
  const manifest = payload.manifest as Record<string, unknown> | undefined;
  if (!submissionId || !templateName || !manifest) return ephemeral('Submission reference is incomplete. Run `/ventero submit` again.');
  const [submission] = await db.select().from(discordSubmissions).where(eq(discordSubmissions.id, submissionId)).limit(1);
  if (!submission) return ephemeral('Submission record not found.');
  if (submission.state !== 'previewed') {
    return ephemeral(`Submission already finalized (\`${submission.state}\`). No second job is created.`);
  }
  const template = await getApprovedTemplate(templateName, component.version);
  const projects = await loadProjects();
  const project = projects.find((p) => p.id === component.project);
  if (!project) return ephemeral('Project policy no longer allows this submission.');
  if (!project.allowedRoles.some((r) => liveEntitlements.roles.includes(r))) {
    return ephemeral('Your role no longer grants access to this project.');
  }
  if (!channelAllowed(project, actor.channelId)) {
    return ephemeral('This channel is no longer allowed for that project.');
  }
  if (!project.templates.includes(template.name)) {
    return ephemeral('This template is no longer enabled for that project.');
  }
  if (project.templateVersions[template.name] !== template.version) {
    return ephemeral('This template version is no longer approved for that project.');
  }
  const parsedManifest = parseManifest(manifest);
  if (parsedManifest.hash !== submission.summary_hash) {
    return ephemeral('The approved summary does not match the template/manifest. No job was created.');
  }
  const admissionInput: AdmissionInput = {
    repo: project.repo,
    project: project.id,
    manifest: parsedManifest.manifest,
    template: { name: template.name, version: template.version },
  };
  const idempotencyKey = `discord:${submission.id}`;
  const admitted = await admitJob(admissionInput, {
    actor: actor.userId,
    role: actor.entitlements.primary,
    guildId: actor.guildId,
    idempotencyKey,
    origin: 'DISCORD',
    project: project.id,
    environment: 'development',
    official: false,
  });
  const nowDate = new Date(now);
  await db.transaction(async (tx) => {
    await tx
      .update(discordSubmissions)
      .set({ state: admitted.replayed ? 'confirmed' : 'confirmed', job_id: admitted.row.id, updated_at: nowDate })
      .where(eq(discordSubmissions.id, submission.id));
    await tx.insert(auditEvents).values({
      job_id: admitted.row.id,
      user_id: actor.userId,
      event_type: 'discord.submission_confirmed',
      detail: {
        component_id: component.id,
        interaction_id: interaction.id,
        application_id: interaction.application_id,
        guild_id: actor.guildId,
        channel_id: actor.channelId,
        project: project.id,
        template: `${template.name}@${template.version}`,
        replayed: admitted.replayed,
      },
      occurred_at: nowDate,
    });
  });

  // Live role revalidation at dispatch boundary: revoking the role between
  // confirm and dispatch denies the lease and leaves the job without a worker.
  const dispatchCheckRoles = await liveMemberRoles(actor);
  const dispatchEntitlements = dispatchCheckRoles ? resolveEntitlements(dispatchCheckRoles, discordOAuthRoleMap()) : null;
  let stateNote = 'Review pending; admin approval/dispatch is a separate boundary.';
  if (!admitted.replayed) {
    if (dispatchEntitlements && (dispatchEntitlements.canSubmitResearch() || dispatchEntitlements.has('admin'))) {
      if (simulationEnabled()) {
        try {
          const preflight = await preflightDispatch(admitted.row);
          const dispatched = await dispatchJob(admitted.row, actor.userId, preflight);
          stateNote = `Simulation job dispatched to \`${dispatched.worker_id}\` (state \`${dispatched.job.state}\`).`;
        } catch (e) {
          await recordAudit({
            event_type: 'discord.dispatch_denied',
            user_id: actor.userId,
            job_id: admitted.row.id,
            detail: { reason: 'preflight-or-dispatch-failed', message: e instanceof Error ? e.message : String(e) },
          }).catch(() => undefined);
          stateNote = `Job created but not dispatched: ${e instanceof Error ? e.message : 'dispatch failed'}.`;
        }
      }
    } else {
      await recordAudit({
        event_type: 'discord.dispatch_denied',
        user_id: actor.userId,
        job_id: admitted.row.id,
        detail: { reason: 'role-revalidated-at-dispatch' },
      }).catch(() => undefined);
      stateNote = 'Job created but not dispatched: your role was revalidated at the dispatch boundary and no longer authorizes a lease.';
    }
  }
  const [fresh] = await db.select().from(jobs).where(eq(jobs.id, admitted.row.id)).limit(1);
  const content = [
    admitted.replayed
      ? `Idempotent replay: submission was already confirmed. Job \`${fresh.display_id}\` (\`${fresh.state}\`).`
      : `Confirmed: job \`${fresh.display_id}\` created in project \`${fresh.project}\`.`,
    `- Job ID: \`${fresh.id}\``,
    `- Display ID: \`${fresh.display_id}\``,
    `- State: \`${fresh.state}\``,
    `- Origin: \`${fresh.origin}\` · environment \`${fresh.environment}\` · official ${fresh.official}`,
    `- ${stateNote}`,
    'Track it with `/ventero status job:' + fresh.display_id + '`.',
  ].join('\n');
  return {
    type: CALLBACK_TYPE.UPDATE_MESSAGE,
    data: { content, components: [] },
  };
}

export interface InteractionResult {
  status: number;
  body: InteractionResponseBody | { error: string };
}

function recordMetric(name: string, value = 1): void {
  // Metrics are counters only; no user IDs in labels or details.
  console.info(`[discord-metric] ${name}=${value}`);
}

async function resolveBotConfig(fetchImpl?: typeof fetch): Promise<DiscordBotConfig & { fetch?: typeof fetch }> {
  const base = discordBotConfig();
  let db: DiscordIntegrationConfig | null = null;
  try {
    db = await runtimeDiscordConfig();
  } catch {
    db = null;
  }
  const config = db ? { ...base, allowedChannelIds: db.allowedChannelIds.length ? db.allowedChannelIds : base.allowedChannelIds, submissionsEnabled: base.submissionsEnabled && db.submissionsEnabled } : base;
  return { ...config, fetch: fetchImpl };
}

/**
 * Process one raw interaction request: signature gate first (callers already
 * verified it), then dedup, then dispatch. Returns HTTP status + JSON body.
 */
export async function processInteraction(
  rawBody: string,
  interaction: DiscordInteraction,
  deps: InteractionDeps = {},
): Promise<InteractionResult> {
  const now = deps.now ?? (() => Date.now());
  const resolvedDeps: Deps = { now, fetchImpl: deps.fetchImpl };
  const config = await resolveBotConfig(deps.fetchImpl);
  if (interaction.application_id !== config.applicationId) {
    recordMetric('interaction_wrong_application');
    return { status: 401, body: { error: 'application mismatch' } };
  }
  if (interaction.type === INTERACTION_TYPE.PING) {
    return { status: 200, body: { type: CALLBACK_TYPE.PONG } };
  }

  const key = { applicationId: interaction.application_id, interactionId: interaction.id };
  const existing = await db
    .select()
    .from(discordInteractions)
    .where(and(eq(discordInteractions.application_id, key.applicationId), eq(discordInteractions.interaction_id, key.interactionId)))
    .limit(1);
  if (existing.length) {
    const row = existing[0];
    if (row.response) return { status: 200, body: row.response as InteractionResponseBody };
    recordMetric('interaction_duplicate_in_progress');
    return { status: 409, body: { error: 'duplicate interaction still processing' } };
  }

  const inserted = await db
    .insert(discordInteractions)
    .values({
      application_id: key.applicationId,
      interaction_id: key.interactionId,
      guild_id: interaction.guild_id ?? null,
      channel_id: interaction.channel_id ?? null,
      interaction_type: interaction.type,
      user_id: interaction.member?.user?.id ?? interaction.user?.id ?? null,
      status: 'processing',
      received_at: new Date(now()),
    })
    .onConflictDoNothing()
    .returning({ interaction_id: discordInteractions.interaction_id });
  if (!inserted.length) {
    const [raced] = await db
      .select()
      .from(discordInteractions)
      .where(and(eq(discordInteractions.application_id, key.applicationId), eq(discordInteractions.interaction_id, key.interactionId)))
      .limit(1);
    if (raced?.response) return { status: 200, body: raced.response as InteractionResponseBody };
    return { status: 409, body: { error: 'duplicate interaction still processing' } };
  }

  let response: InteractionResponseBody;
  try {
    const actor = await resolveActor(interaction, config);
    if (interaction.type === INTERACTION_TYPE.APPLICATION_COMMAND) {
      response = await handleCommand(interaction, actor, resolvedDeps);
    } else if (interaction.type === INTERACTION_TYPE.MESSAGE_COMPONENT) {
      response = await handleComponent(interaction, actor, resolvedDeps);
    } else {
      response = ephemeral('Unsupported interaction type.');
    }
  } catch (e) {
    console.warn('[discord] interaction failed', e instanceof Error ? e.message : e);
    const message = e instanceof Error ? e.message : 'interaction failed';
    recordMetric('interaction_failed');
    response =
      message.includes('mapped Ventero role')
        ? ephemeral('Your Discord account has no Ventero role mapping. Access denied.')
        : message.includes('guild') || message.includes('channel')
          ? ephemeral('This guild or channel is not authorized for Ventero.')
          : ephemeral('Ventero could not process this interaction. Fail-closed; no action was taken.');
  }

  await db
    .update(discordInteractions)
    .set({ status: 'completed', response, completed_at: new Date(now()) })
    .where(and(eq(discordInteractions.application_id, key.applicationId), eq(discordInteractions.interaction_id, key.interactionId)))
    .catch((err) => console.warn('[discord] failed to persist interaction response', err));
  return { status: 200, body: response };
}

export function configErrorResponse(e: unknown): { status: number; body: { error: string } } {
  if (e instanceof DiscordConfigError) return { status: e.status, body: { error: e.message } };
  return { status: 500, body: { error: 'interaction service unavailable' } };
}
