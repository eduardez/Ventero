/**
 * File: src/lib/server/discord/interactions.ts
 * Purpose: Signed HTTP interaction orchestrator: request validation, dedup,
 *          identity resolution via targeted guild member lookup, command
 *          handling (ping/whoami/templates/preview/help/submit/jobs/status/
 *          cancel/results) and component confirmation bound to one actor,
 *          guild, channel and expiry. All effects go through shared services.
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
import { fetchGuildMember } from './rest';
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
  if (!config.allowedChannelIds.includes(channelId)) throw new Error('interaction channel is not allow-listed');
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
  if (parts[1] !== 'confirm' && parts[1] !== 'discard') return null;
  return { action: parts[1], id: parts[2] };
}

export async function handleComponent(interaction: DiscordInteraction, actor: ActorContext, deps: Deps): Promise<InteractionResponseBody> {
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
  if (component.expires_at.getTime() <= now) return ephemeral('This confirmation has expired. Run `/ventero submit` again.');
  if (component.consumed_at) return ephemeral('This confirmation was already processed; no second job is created.');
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
  const config = discordBotConfig();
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
