/**
 * File: src/lib/server/discord/commands.ts
 * Purpose: Gateway command catalogue for the guild-scoped `/ventero` command
 *          plus pure normalize/diff helpers used by the registration CLI
 *          (target-only, never global, preserves unmanaged commands).
 * Backlinks: src/lib/server/discord/rest.ts, scripts/discord/commands.ts,
 *            docs/discord/comandos.md
 * Last: 2027-01-01
 */

export interface CommandOption {
  type: number;
  name: string;
  description: string;
  required?: boolean;
  choices?: Array<{ name: string; value: string }>;
}

export interface CommandDefinition {
  name: string;
  description: string;
  type?: number;
  options?: CommandOption[];
}

const OPTION_TYPE = {
  string: 3,
  integer: 4,
  boolean: 5,
  subcommand: 1,
} as const;

/** Managed catalogue. Every entry is created/updated only in the DEV guild. */
export const MANAGED_COMMANDS: CommandDefinition[] = [
  {
    name: 'ventero',
    description: 'Ventero research operations (Cervantes Labs DEV)',
    type: 1,
    options: [
      { type: OPTION_TYPE.subcommand, name: 'ping', description: 'Check that Ventero interactions are reachable.' },
      { type: OPTION_TYPE.subcommand, name: 'whoami', description: 'Show your resolved Ventero identity and roles.' },
      { type: OPTION_TYPE.subcommand, name: 'templates', description: 'List approved research templates.' },
      {
        type: OPTION_TYPE.subcommand,
        name: 'preview',
        description: 'Dry-run a template preview; reserves nothing and launches nothing.',
        options: [
          { type: OPTION_TYPE.string, name: 'template', description: 'Template name', required: true },
          { type: OPTION_TYPE.string, name: 'params', description: 'key=value overrides', required: false },
        ],
      },
      { type: OPTION_TYPE.subcommand, name: 'help', description: 'Show available Ventero commands.' },
      { type: OPTION_TYPE.subcommand, name: 'queues', description: 'List ClearML queues authorized for you in this channel project.' },
      {
        type: OPTION_TYPE.subcommand,
        name: 'jobs',
        description: 'List your jobs, optionally filtered by state.',
        options: [
          {
            type: OPTION_TYPE.string,
            name: 'state',
            description: 'Filter by job state',
            required: false,
            choices: [
              { name: 'Pending review', value: 'PENDING_REVIEW' },
              { name: 'Queued', value: 'QUEUED' },
              { name: 'Running', value: 'RUNNING' },
              { name: 'Completed', value: 'COMPLETED' },
              { name: 'Failed', value: 'FAILED' },
              { name: 'Cancelled', value: 'CANCELLED' },
            ],
          },
        ],
      },
      {
        type: OPTION_TYPE.subcommand,
        name: 'status',
        description: 'Show a job by job ID, or a PR run by run ID.',
        options: [
          { type: OPTION_TYPE.string, name: 'job', description: 'Display ID (e.g. CL-000123) or UUID', required: false },
          { type: OPTION_TYPE.string, name: 'run', description: 'Run display ID (e.g. V-1042)', required: false },
        ],
      },
      {
        type: OPTION_TYPE.subcommand,
        name: 'cancel',
        description: 'Cancel a job you own.',
        options: [
          { type: OPTION_TYPE.string, name: 'job', description: 'Display ID or UUID', required: true },
        ],
      },
      {
        type: OPTION_TYPE.subcommand,
        name: 'results',
        description: 'Show metrics and artifacts for one of your jobs.',
        options: [
          { type: OPTION_TYPE.string, name: 'job', description: 'Display ID or UUID', required: true },
        ],
      },
      {
        type: OPTION_TYPE.subcommand,
        name: 'run',
        description: 'Run the approved profile for a pull request (pr:12, pr:#12, pr:owner/repo#12 or PR URL).',
        options: [
          { type: OPTION_TYPE.string, name: 'pr', description: 'PR number, #12, PR12, owner/repo#12 or GitHub PR URL', required: true },
        ],
      },
      {
        type: OPTION_TYPE.subcommand,
        name: 'logs',
        description: 'Show the last sanitized console log lines for a PR run (default 25).',
        options: [
          { type: OPTION_TYPE.string, name: 'run', description: 'Run display ID (e.g. V-1042)', required: true },
          { type: OPTION_TYPE.string, name: 'lines', description: 'Lines to show (default 25, max 100)', required: false },
        ],
      },
      {
        type: OPTION_TYPE.subcommand,
        name: 'rerun',
        description: 'Rerun a prior run with new confirmation (new attempt, same PR or current head).',
        options: [
          { type: OPTION_TYPE.string, name: 'run', description: 'Run display ID (e.g. V-1042)', required: true },
        ],
      },
      {
        type: OPTION_TYPE.subcommand,
        name: 'submit',
        description: 'Prepare a simulation job submission for review (legacy template flow).',
        options: [
          { type: OPTION_TYPE.string, name: 'template', description: 'Template name', required: false },
          { type: OPTION_TYPE.string, name: 'params', description: 'key=value overrides', required: false },
          { type: OPTION_TYPE.string, name: 'project', description: 'Project policy ID', required: false },
        ],
      },
    ],
  } as CommandDefinition,
];

export interface RemoteCommand {
  name?: string;
  description?: string;
  type?: number;
  options?: unknown[];
  [key: string]: unknown;
}

function normalizeOptions(options: unknown): unknown[] {
  if (!Array.isArray(options)) return [];
  return options
    .map((opt) => {
      if (!opt || typeof opt !== 'object') return null;
      const rec = opt as Record<string, unknown>;
      const normalized: Record<string, unknown> = {
        type: rec.type,
        name: rec.name,
        description: rec.description,
      };
      if (rec.required === true) normalized.required = true;
      if (Array.isArray(rec.choices)) {
        normalized.choices = rec.choices
          .map((choice) => {
            if (!choice || typeof choice !== 'object') return null;
            const c = choice as Record<string, unknown>;
            return { name: c.name, value: c.value };
          })
          .filter(Boolean);
      }
      if (Array.isArray(rec.options)) normalized.options = normalizeOptions(rec.options);
      return normalized;
    })
    .filter((o): o is Record<string, unknown> => o !== null)
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

export function normalizeCommand(command: CommandDefinition | RemoteCommand): Record<string, unknown> {
  const rec = command as Record<string, unknown>;
  const result: Record<string, unknown> = {
    name: rec.name,
    description: rec.description,
  };
  if (rec.type !== undefined) result.type = rec.type;
  if (Array.isArray(rec.options) && rec.options.length > 0) {
    result.options = normalizeOptions(rec.options).map((opt) => {
      const rec2 = opt as Record<string, unknown>;
      const out: Record<string, unknown> = {
        type: rec2.type,
        name: rec2.name,
        description: rec2.description,
      };
      if (rec2.required === true) out.required = true;
      if (Array.isArray(rec2.choices)) out.choices = rec2.choices;
      if (Array.isArray(rec2.options)) out.options = rec2.options;
      return out;
    });
  }
  return result;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    return `{${Object.keys(rec)
      .filter((k) => rec[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export interface CommandPlan {
  managedNames: string[];
  unmanagedNames: string[];
  toCreate: string[];
  toUpdate: string[];
  unchanged: string[];
  next: CommandDefinition[];
  noOp: boolean;
}

/**
 * Diff managed definitions against the remote guild list. Unmanaged commands
 * are preserved verbatim; a matching canonical shape makes the plan a no-op.
 */
export function planCommands(managed: readonly CommandDefinition[], remote: readonly RemoteCommand[]): CommandPlan {
  const managedNames = managed.map((c) => c.name);
  const managedByName = new Map(managed.map((c) => [c.name, normalizeCommand(c)]));
  const remoteByName = new Map(remote.filter((c) => typeof c.name === 'string').map((c) => [c.name as string, c]));
  const unmanaged = remote.filter((c) => typeof c.name === 'string' && !managedNames.includes(c.name as string));
  const toCreate: string[] = [];
  const toUpdate: string[] = [];
  const unchanged: string[] = [];
  for (const definition of managed) {
    const normalized = managedByName.get(definition.name)!;
    const existing = remoteByName.get(definition.name);
    if (!existing) {
      toCreate.push(definition.name);
      continue;
    }
    if (canonicalJson(normalizeCommand(existing)) === canonicalJson(normalized)) {
      unchanged.push(definition.name);
    } else {
      toUpdate.push(definition.name);
    }
  }
  const noOp = toCreate.length === 0 && toUpdate.length === 0;
  const next: CommandDefinition[] = [
    ...unmanaged.map((c) => c as CommandDefinition),
    ...(noOp ? managed.map((c) => normalizeCommand(c) as unknown as CommandDefinition) : managed),
  ];
  return {
    managedNames,
    unmanagedNames: unmanaged.map((c) => c.name as string),
    toCreate,
    toUpdate,
    unchanged,
    next,
    noOp,
  };
}
