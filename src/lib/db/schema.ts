/**
 * File: src/lib/db/schema.ts
 * Purpose: Drizzle ORM schema definitions for PostgreSQL.
 * Backlinks: consumed by src/lib/server/db and tests
 * Last: 2025-12-30
 */

import { sql } from 'drizzle-orm';
import {
  pgSequence,
  pgTable,
  text,
  integer,
  timestamp,
  uuid,
  jsonb,
  boolean,
  numeric,
  index,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

// Principals (users) — stored as Discord IDs for now, with role snapshots
export const principals = pgTable('principals', {
  discord_user_id: text('discord_user_id').primaryKey(),
  role: text('role').notNull(),
  role_snapshot: jsonb('role_snapshot').notNull().default({}),
  suspended_at: timestamp('suspended_at', { withTimezone: true }),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// Workers — physical hardware nodes
export const workers = pgTable('workers', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  discord_role_id: text('discord_role_id').notNull(),
  capability: text('capability').array().notNull().default([]),
  trust_profile: text('trust_profile').notNull(),
  queue: text('queue').notNull(),
  israfel: boolean('israfel').notNull().default(false),
  gpu_type: text('gpu_type').notNull(),
  gpu_memory_gb: integer('gpu_memory_gb').notNull(),
  supports_bf16: boolean('supports_bf16').notNull().default(false),
  clearml_id: text('clearml_id').unique(),
  node_id: uuid('node_id').references(() => nodes.id, { onDelete: 'set null' }),
  is_trusted_smoke: boolean('is_trusted_smoke').notNull().default(false),
  state: text('state').notNull(),
  owner_discord_user_id: text('owner_discord_user_id'),
  enrolled_at: timestamp('enrolled_at', { withTimezone: true }),
  policy: jsonb('policy').notNull().default({}),
  last_heartbeat_at: timestamp('last_heartbeat_at', { withTimezone: true }),
  local_state: text('local_state'),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// Jobs — the core entity with state machine
export const jobs = pgTable('jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  display_id: text('display_id').notNull().unique(),
  repo: text('repo').notNull(),
  project: text('project').notNull(),
  commit_sha: text('commit_sha').notNull(),
  manifest_json: text('manifest_json').notNull().default('{}'),
  manifest_hash: text('manifest_hash').notNull(),
  kind: text('kind').notNull().default('smoke'),
  trust_profile: text('trust_profile').notNull().default('TRUSTED_SMOKE'),
  image: text('image').notNull(),
  image_digest: text('image_digest').notNull(),
  owner_discord_user_id: text('owner_discord_user_id').notNull(),
  guild_id: text('guild_id').notNull(),
  state: text('state').notNull(),
  state_machine: text('state_machine').notNull(),
  priority: integer('priority').notNull(),
  attempts: integer('attempts').notNull().default(0),
  max_attempts: integer('max_attempts').notNull().default(3),
  assigned_worker_id: text('assigned_worker_id'),
  idempotency_key: text('idempotency_key').unique(),
  origin: text('origin').notNull().default('ADMIN_WEB'),
  environment: text('environment').notNull().default('development'),
  official: boolean('official').notNull().default(false),
  resources: jsonb('resources').notNull().default({}),
  vram_gb_required: integer('vram_gb_required').notNull().default(0),
  needs_bf16: boolean('needs_bf16').notNull().default(false),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  expires_at: timestamp('expires_at', { withTimezone: true }).notNull().defaultNow(),
  expires_at_exceeded: boolean('expires_at_exceeded').notNull().default(false),
});

// Job attempts — tracking retries and state changes.
// Complements resource_reservations_active_worker_unique: at most one open
// attempt per job and per worker.
export const jobAttempts = pgTable(
  'job_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    job_id: text('job_id').notNull(),
    attempt_id: text('attempt_id').notNull(),
    attempt_number: integer('attempt_number').notNull().default(1),
    generation: integer('generation').notNull().default(1),
    state: text('state').notNull(),
    backend: text('backend'),
    external_id: text('external_id'),
    outcome: text('outcome'),
    lease_expires_at: timestamp('lease_expires_at', { withTimezone: true }),
    started_at: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    ended_at: timestamp('ended_at', { withTimezone: true }),
    error: text('error'),
    worker_id: text('worker_id'),
    resource_reservation_id: text('resource_reservation_id'),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('job_attempts_open_job_unique')
      .on(table.job_id)
      .where(sql`${table.state} != 'FINISHED'`),
    uniqueIndex('job_attempts_open_worker_unique')
      .on(table.worker_id)
      .where(sql`${table.state} != 'FINISHED'`),
  ],
);

// Job events — audit trail of state changes
export const jobEvents = pgTable('job_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  job_id: text('job_id').notNull(),
  event_type: text('event_type').notNull(),
  detail: jsonb('detail').notNull().default({}),
  occurred_at: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
});

// Reviews — approvals and rejections
export const reviews = pgTable('reviews', {
  job_id: text('job_id').notNull(),
  job_attempt_id: text('job_attempt_id').notNull(),
  decision: text('decision').notNull(),
  decision_detail: jsonb('decision_detail').notNull().default({}),
  decided_by: text('decided_by').notNull(),
  occurred_at: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
  resolved_at: timestamp('resolved_at', { withTimezone: true }),
  resolved: boolean('resolved').notNull().default(false),
});

// Config revisions — versioned configuration
export const configRevisions = pgTable('config_revisions', {
  config_key: text('config_key').notNull(),
  value: jsonb('value').notNull().default({}),
  version: text('version').notNull(),
  applied_at: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
  applied_by: text('applied_by').notNull(),
});

// Audit events — system-wide events
export const auditEvents = pgTable('audit_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  job_id: text('job_id'),
  job_attempt_id: text('job_attempt_id'),
  user_id: text('user_id'),
  event_type: text('event_type').notNull(),
  detail: jsonb('detail').notNull().default({}),
  occurred_at: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
});

// Resource reservations — for scheduling and concurrency
export const resourceReservations = pgTable(
  'resource_reservations',
  {
    job_id: text('job_id').notNull(),
    worker_id: text('worker_id').notNull(),
    active: boolean('active').notNull().default(true),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('resource_reservations_active_worker_unique')
      .on(table.worker_id)
      .where(sql`${table.active} = true`),
  ],
);

// Usage accounting — for billing and quotas
export const usageAccounting = pgTable('usage_accounting', {
  job_id: text('job_id'),
  job_attempt_id: text('job_attempt_id'),
  user_id: text('user_id'),
  metric_type: text('metric_type').notNull(),
  value: numeric('value', { precision: 10, scale: 2 }).default('0'),
  unit: text('unit').notNull().default('hours'),
  occurred_at: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
});

// Quota policies — for rate limiting and limits
export const quotaPolicies = pgTable('quota_policies', {
  policy_type: text('policy_type').notNull(),
  limit: integer('limit').notNull(),
  used: integer('used').notNull().default(0),
  period_start: timestamp('period_start', { withTimezone: true }).notNull(),
  period_end: timestamp('period_end', { withTimezone: true }).notNull(),
  reset_at: timestamp('reset_at', { withTimezone: true }).notNull(),
});


// Artifact references — metadata (and optional data/local URIs) for job outputs
export const artifactReferences = pgTable('artifact_references', {
  id: uuid('id').primaryKey().defaultRandom(),
  job_id: text('job_id').notNull(),
  attempt_id: text('attempt_id'),
  kind: text('kind').notNull(),
  name: text('name').notNull(),
  uri: text('uri').notNull(),
  size_bytes: integer('size_bytes'),
  sha256: text('sha256'),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ClearML sync — for tracking ClearML tasks
export const clearmlSync = pgTable('clearml_sync', {
  clearml_task_id: text('clearml_task_id').notNull(),
  job_id: text('job_id').notNull(),
  clearml_status: text('clearml_status').notNull(),
  status_updated_at: timestamp('status_updated_at', { withTimezone: true }).notNull().defaultNow(),
  job_attempt_id: text('job_attempt_id'),
  worker_id: text('worker_id'),
});

// Node credentials — RFC 9421 P-256 public keys (keyid = sha256 SPKI DER).
// Legacy cert_* columns stay nullable for migration compat; pre-existing
// cert-only rows cannot authenticate and require re-enrollment.
// Revocation is checked by Ventero on every request (revoked_at), independent
// of Cloudflare.
export const nodeCredentials = pgTable('node_credentials', {
  id: uuid('id').primaryKey().defaultRandom(),
  worker_id: uuid('worker_id').notNull(),
  cert_fingerprint: text('cert_fingerprint').unique(),
  cert_pem: text('cert_pem'),
  public_key_pem: text('public_key_pem'),
  key_fingerprint: text('key_fingerprint').unique(),
  expires_at: timestamp('expires_at', { withTimezone: true }),
  superseded_at: timestamp('superseded_at', { withTimezone: true }),
  revoked_at: timestamp('revoked_at', { withTimezone: true }),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// Single-use RFC 9421 request nonces. Atomic consumption via INSERT ... ON
// CONFLICT DO NOTHING; expired rows are lazily deleted.
export const nodeRequestNonces = pgTable('node_request_nonces', {
  nonce: text('nonce').primaryKey(),
  key_fingerprint: text('key_fingerprint').notNull(),
  expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
});

// Enrollment sessions — single-use code, 10 minute lifetime.
export const enrollSessions = pgTable('enroll_sessions', {
  code: text('code').primaryKey(),
  key_fingerprint: text('key_fingerprint').notNull(),
  hostname: text('hostname').notNull(),
  gpu_count: integer('gpu_count').notNull().default(0),
  expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
  consumed_at: timestamp('consumed_at', { withTimezone: true }),
  approved_at: timestamp('approved_at', { withTimezone: true }),
  approved_by: text('approved_by'),
  worker_id: uuid('worker_id'),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// Approved job templates with typed params schema and pinned image digest.
export const templateVersions = pgTable(
  'template_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    version: text('version').notNull(),
    params_schema: jsonb('params_schema').notNull().default({}),
    image: text('image').notNull(),
    image_digest: text('image_digest').notNull(),
    approved_by: text('approved_by'),
    approved_at: timestamp('approved_at', { withTimezone: true }),
  },
  (table) => [uniqueIndex('template_versions_name_version_unique').on(table.name, table.version)],
);

// Metric events — telemetry streamed by attempts; deduplicated per (attempt, stream, seq).
export const metricEvents = pgTable(
  'metric_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    attempt_id: uuid('attempt_id').notNull(),
    stream: text('stream').notNull(),
    seq: integer('seq').notNull(),
    step: integer('step'),
    metric: text('metric').notNull(),
    split: text('split'),
    value: numeric('value').notNull(),
    received_at: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('metric_events_attempt_stream_seq_unique').on(table.attempt_id, table.stream, table.seq)],
);

// Outbox — rows written in the same transaction as metric_events; drained by pg-boss.
export const outbox = pgTable(
  'outbox',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    attempt_id: uuid('attempt_id').notNull(),
    type: text('type').notNull(),
    payload: jsonb('payload').notNull().default({}),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    processed_at: timestamp('processed_at', { withTimezone: true }),
  },
  (table) => [index('outbox_unprocessed_idx').on(table.processed_at).where(sql`${table.processed_at} is null`)],
);

// Discord HTTP interactions — dedup per application+interaction ID, cached response.
export const discordInteractions = pgTable(
  'discord_interactions',
  {
    application_id: text('application_id').notNull(),
    interaction_id: text('interaction_id').notNull(),
    guild_id: text('guild_id'),
    channel_id: text('channel_id'),
    interaction_type: integer('interaction_type').notNull(),
    user_id: text('user_id'),
    status: text('status').notNull().default('processing'),
    response: jsonb('response'),
    received_at: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    completed_at: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => [uniqueIndex('discord_interactions_app_interaction_unique').on(table.application_id, table.interaction_id)],
);

// Discord components (buttons/modals) — single-use, expiring, bound to actor/guild/channel/version.
export const discordComponents = pgTable(
  'discord_components',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    action: text('action').notNull(),
    actor_id: text('actor_id').notNull(),
    guild_id: text('guild_id').notNull(),
    channel_id: text('channel_id').notNull(),
    project: text('project').notNull(),
    version: text('version').notNull(),
    payload: jsonb('payload').notNull().default({}),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumed_at: timestamp('consumed_at', { withTimezone: true }),
    consumed_by_interaction: text('consumed_by_interaction'),
  },
  (table) => [index('discord_components_lookup_idx').on(table.actor_id, table.action)],
);

// Discord submissions — one row per logical submission (actor+component+payload).
export const discordSubmissions = pgTable(
  'discord_submissions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    actor_id: text('actor_id').notNull(),
    guild_id: text('guild_id').notNull(),
    channel_id: text('channel_id').notNull(),
    project: text('project').notNull(),
    template: text('template').notNull(),
    template_version: text('template_version').notNull(),
    summary_hash: text('summary_hash').notNull(),
    state: text('state').notNull().default('previewed'),
    job_id: uuid('job_id'),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('discord_submissions_actor_idx').on(table.actor_id, table.state),
    index('discord_submissions_job_idx').on(table.job_id),
  ],
);

// Discord explicit allowlist registrations (future pilot readiness).
export const discordGuildRegistrations = pgTable(
  'discord_guild_registrations',
  {
    guild_id: text('guild_id').primaryKey(),
    application_id: text('application_id').notNull(),
    channel_ids: jsonb('channel_ids').notNull().default([]),
    enabled: boolean('enabled').notNull().default(false),
    registered_by: text('registered_by').notNull(),
    registered_at: timestamp('registered_at', { withTimezone: true }).notNull().defaultNow(),
  },
);

// Discord managed command registration snapshots for safe rollback.
export const discordCommandRegistry = pgTable(
  'discord_command_registry',
  {
    application_id: text('application_id').notNull(),
    guild_id: text('guild_id').notNull(),
    previous: jsonb('previous').notNull().default([]),
    managed: jsonb('managed').notNull().default([]),
    applied_at: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
    applied_by: text('applied_by').notNull(),
  },
  (table) => [uniqueIndex('discord_command_registry_app_guild_unique').on(table.application_id, table.guild_id)],
);

// Run artifacts — trusted build provenance binding a profile+repository+commit
// to an executable digest. A tag or PR label alone never authorizes compute.
export const runArtifacts = pgTable(
  'run_artifacts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    profile_name: text('profile_name').notNull(),
    profile_version: text('profile_version').notNull(),
    repository_id: text('repository_id').notNull(),
    commit_sha: text('commit_sha').notNull(),
    image_digest: text('image_digest').notNull(),
    code_revision: text('code_revision').notNull(),
    provenance: jsonb('provenance').notNull().default({}),
    approved_by: text('approved_by'),
    approved_at: timestamp('approved_at', { withTimezone: true }),
    revoked_at: timestamp('revoked_at', { withTimezone: true }),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('run_artifacts_lookup_idx').on(
      table.profile_name,
      table.profile_version,
      table.repository_id,
      table.commit_sha
    ),
  ],
);

// Runs — one PR-driven researcher run. Admission, execution and notification
// health are distinct columns; only ADMITTED non-terminal runs are unique.
export const runs = pgTable(
  'runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    display_id: text('display_id').notNull().unique(),
    project: text('project').notNull(),
    guild_id: text('guild_id').notNull(),
    channel_id: text('channel_id').notNull(),
    requester_id: text('requester_id').notNull(),
    interaction_id: text('interaction_id').notNull(),
    job_id: text('job_id'),
    execution_mode: text('execution_mode').notNull(),
    admission_state: text('admission_state').notNull(),
    execution_state: text('execution_state').notNull(),
    notification_state: text('notification_state').notNull().default('pending'),
    dispatch_state: text('dispatch_state').notNull().default('none'),
    reason: text('reason'),
    repository_id: text('repository_id').notNull(),
    repo: text('repo').notNull(),
    pr_number: integer('pr_number').notNull(),
    head_sha: text('head_sha').notNull(),
    base_sha: text('base_sha').notNull(),
    pr_url: text('pr_url').notNull(),
    profile_name: text('profile_name').notNull(),
    profile_version: text('profile_version').notNull(),
    profile_digest: text('profile_digest').notNull(),
    artifact_id: uuid('artifact_id'),
    prior_run_id: uuid('prior_run_id'),
    active_key: text('active_key'),
    parent_message_id: text('parent_message_id'),
    thread_id: text('thread_id'),
    thread_name: text('thread_name').notNull(),
    pr_comment_id: text('pr_comment_id'),
    task_id: text('task_id'),
    attempt_marker: text('attempt_marker'),
    cancel_requested_at: timestamp('cancel_requested_at', { withTimezone: true }),
    cancel_requested_by: text('cancel_requested_by'),
    result: jsonb('result').notNull().default({}),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    terminal_at: timestamp('terminal_at', { withTimezone: true }),
    reconcile_owner: text('reconcile_owner'),
    reconcile_lease_until: timestamp('reconcile_lease_until', { withTimezone: true }),
    // Declared queue selection (PR manifest queue or profile clearMlQueue) and
    // effective max runtime cap used at admission/dispatch.
    requested_queue: text('requested_queue'),
    max_runtime_minutes: integer('max_runtime_minutes'),
    thread_status_message_id: text('thread_status_message_id'),
  },
  (table) => [
    uniqueIndex('runs_active_key_unique').on(table.active_key),
    index('runs_job_idx').on(table.job_id),
    index('runs_thread_idx').on(table.thread_id),
  ],
);

// Run events — append-only history per run.
export const runEvents = pgTable(
  'run_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    run_id: uuid('run_id').notNull(),
    seq: integer('seq').notNull(),
    kind: text('kind').notNull(),
    detail: jsonb('detail').notNull().default({}),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('run_events_run_seq_unique').on(table.run_id, table.seq)],
);

// Run deliveries — transactional outbox keyed by run, sequence and destination.
export const runDeliveries = pgTable(
  'run_deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    run_id: uuid('run_id').notNull(),
    seq: integer('seq').notNull(),
    destination: text('destination').notNull(),
    kind: text('kind').notNull(),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    next_attempt_at: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lease_owner: text('lease_owner'),
    lease_expires_at: timestamp('lease_expires_at', { withTimezone: true }),
    remote_id: text('remote_id'),
    last_error: text('last_error'),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    sent_at: timestamp('sent_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('run_deliveries_key_unique').on(
      table.run_id,
      table.seq,
      table.destination,
      table.kind
    ),
    index('run_deliveries_pending_idx').on(table.status, table.next_attempt_at),
  ],
);

// Run dispatch intents — persisted before remote ClearML create/enqueue so a
// lost response can be reconciled by unique attempt marker, never re-enqueued blind.
export const runDispatchIntents = pgTable('run_dispatch_intents', {
  id: uuid('id').primaryKey().defaultRandom(),
  run_id: uuid('run_id').notNull(),
  attempt_marker: text('attempt_marker').notNull().unique(),
  state: text('state').notNull().default('CREATED'),
  clearml_task_id: text('clearml_task_id'),
  error: text('error'),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// Monotonic run display IDs (V-1042).
export const runDisplaySeq = pgSequence('run_display_seq', { startWith: 1001, increment: 1 });

// Physical nodes — one row per contributor machine (hostname), independent of
// the ClearML agent(s) it runs and the GPUs it installs. Workers are ClearML
// agents bound to a node (node_id); a worker is never a new node.
export const nodes = pgTable('nodes', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  state: text('state').notNull().default('PENDING'),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// GPU devices — physical accelerators keyed by hardware UUID. VRAM is stored
// once per device (memory_mb), never per ClearML agent, so identical GPUs
// reported by several workers are never double-counted.
export const gpuDevices = pgTable(
  'gpu_devices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    node_id: uuid('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    uuid: text('uuid').unique(),
    model: text('model').notNull().default('unknown'),
    memory_mb: integer('memory_mb').notNull().default(0),
    state: text('state').notNull().default('PRESENT'),
    discovered_at: timestamp('discovered_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('gpu_devices_node_idx').on(table.node_id)],
);

// Queue policies — researcher-declarative ClearML queue catalog. One row per
// ClearML queue name discovered via queues.get_all; Ventero never creates or
// deletes ClearML queues. `enabled` defaults false; `present_in_catalog=false`
// marks a queue STALE after a sync that no longer lists it. Bindings are the
// admission allow-list: [{ project, roles: Role[] }]. hardware_requirements is
// informational metadata only (never used for placement).
export const queuePolicies = pgTable('queue_policies', {
  id: uuid('id').primaryKey().defaultRandom(),
  queue_name: text('queue_name').notNull().unique(),
  clearml_queue_id: text('clearml_queue_id'),
  enabled: boolean('enabled').notNull().default(false),
  description: text('description').notNull().default(''),
  hardware_requirements: jsonb('hardware_requirements').notNull().default({}),
  project_bindings: jsonb('project_bindings').notNull().default([]),
  present_in_catalog: boolean('present_in_catalog').notNull().default(true),
  stale_at: timestamp('stale_at', { withTimezone: true }),
  last_synced_at: timestamp('last_synced_at', { withTimezone: true }),
  created_by: text('created_by').notNull().default('catalog.sync'),
  updated_by: text('updated_by').notNull().default('catalog.sync'),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// Queue catalog revisions — non-secret metadata change history (enable/disable
// and binding changes), append-only audit trail.
export const queuePolicyRevisions = pgTable(
  'queue_policy_revisions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    queue_name: text('queue_name').notNull(),
    change_type: text('change_type').notNull(),
    changed_by: text('changed_by').notNull(),
    summary: jsonb('summary').notNull().default({}),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('queue_policy_revisions_queue_idx').on(table.queue_name, table.created_at)],
);

// Integration operational config — versioned, non-secret JSON per integration
// (discord | github | clearml). Latest version wins; rows are append-only.
export const integrationConfig = pgTable(
  'integration_config',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    integration: text('integration').notNull(),
    version: integer('version').notNull(),
    config: jsonb('config').notNull().default({}),
    status: text('status').notNull().default('NOT_CONFIGURED'),
    status_detail: text('status_detail'),
    last_test_at: timestamp('last_test_at', { withTimezone: true }),
    last_test_ok: boolean('last_test_ok'),
    updated_by: text('updated_by').notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('integration_config_integration_version_unique').on(table.integration, table.version),
    index('integration_config_integration_idx').on(table.integration, table.version),
  ],
);

// Integration config/status history — who/when/what changed (non-secret).
export const integrationConfigRevisions = pgTable(
  'integration_config_revisions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    integration: text('integration').notNull(),
    version: integer('version').notNull(),
    change_type: text('change_type').notNull(),
    changed_by: text('changed_by').notNull(),
    summary: jsonb('summary').notNull().default({}),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('integration_config_revisions_integration_idx').on(table.integration, table.created_at)],
);

// Integration secrets — envelope-encrypted (DEK wrapped by VENTERO_MASTER_KEY).
// Never returned in full to clients; only `masked` (last 4) leaves the server.
export const integrationSecrets = pgTable(
  'integration_secrets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    integration: text('integration').notNull(),
    key: text('key').notNull(),
    version: integer('version').notNull().default(1),
    masked: text('masked').notNull(),
    key_id: text('key_id').notNull(),
    wrapped_dek: text('wrapped_dek').notNull(),
    wrapped_dek_iv: text('wrapped_dek_iv').notNull(),
    wrapped_dek_tag: text('wrapped_dek_tag').notNull(),
    ciphertext: text('ciphertext').notNull(),
    ciphertext_iv: text('ciphertext_iv').notNull(),
    ciphertext_tag: text('ciphertext_tag').notNull(),
    updated_by: text('updated_by').notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('integration_secrets_integration_key_unique').on(table.integration, table.key)],
);

// Run log delivery cursors — per-run ClearML log cursor (last scroll id and
// last event timestamp for restart-safe incremental fetch) plus the interval
// gate for Discord thread status edits. Full logs stay in ClearML; this table
// stores only cursor and status metadata.
export const runLogCursors = pgTable('run_log_cursors', {
  run_id: uuid('run_id').primaryKey(),
  last_scroll_id: text('last_scroll_id'),
  last_event_timestamp: text('last_event_timestamp'),
  last_status_at: timestamp('last_status_at', { withTimezone: true }),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
