#!/usr/bin/env bun
/**
 * File: scripts/discord/commands.ts
 * Purpose: DEV-only guild command registration CLI for the `/ventero` command.
 *          Target-scoped, requires --target <appId>:<guildId> matching the
 *          explicit DEV allowlist and --apply for writes. Reads current guild
 *          commands, preserves unmanaged ones, snapshots managed definitions to
 *          PostgreSQL (`discord_command_registry`) for rollback, and is a no-op
 *          on a second apply. Never touches global commands or deletes unrelated
 *          commands. No network at import; only on explicit subcommands.
 * Backlinks: src/lib/server/discord/commands.ts, src/lib/server/discord/config.ts,
 *            src/lib/server/discord/rest.ts, docs/discord/instalacion-dev.md
 * Last: 2027-01-01
 */

import { Client } from 'pg';
import {
  MANAGED_COMMANDS,
  planCommands,
  type CommandDefinition,
  type RemoteCommand,
} from '../../src/lib/server/discord/commands.ts';
import { discordRegistrationAllowlist } from '../../src/lib/server/discord/config.ts';
import { fetchApplicationIdentity, discordRest } from '../../src/lib/server/discord/rest.ts';

const args = process.argv.slice(2);
const command = args[0] ?? 'plan';
const apply = args.includes('--apply');
function flag(name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function parseTarget(raw: string | undefined): { appId: string; guildId: string } {
  const allow = discordRegistrationAllowlist(process.env);
  const target = raw ?? `${allow.applicationId}:${allow.guildId}`;
  const [appId, guildId, extra] = target.split(':');
  if (!appId || !guildId || extra !== undefined) {
    throw new Error('--target must be <applicationId>:<guildId>');
  }
  if (appId !== allow.applicationId || guildId !== allow.guildId) {
    throw new Error('target does not match DISCORD_DEV_APPLICATION_ID/DISCORD_DEV_GUILD_ID allowlist');
  }
  return { appId, guildId };
}

function botToken(): string {
  const token = process.env.DISCORD_BOT_TOKEN?.trim();
  if (!token) throw new Error('DISCORD_BOT_TOKEN is required');
  return token;
}

function databaseUrl(): string {
  return process.env.DATABASE_URL || 'postgresql://ventero:ventero@localhost:5432/ventero';
}

async function readRemote(appId: string, guildId: string): Promise<RemoteCommand[]> {
  return discordRest<RemoteCommand[]>(`/applications/${appId}/guilds/${guildId}/commands`, {
    botToken: botToken(),
  });
}

async function writeRemote(appId: string, guildId: string, commands: CommandDefinition[]): Promise<void> {
  await discordRest<unknown>(`/applications/${appId}/guilds/${guildId}/commands`, {
    method: 'PUT',
    body: commands,
    botToken: botToken(),
  });
}

async function snapshot(appId: string, guildId: string, previous: CommandDefinition[], managed: CommandDefinition[]): Promise<void> {
  const client = new Client({ connectionString: databaseUrl() });
  await client.connect();
  try {
    await client.query(
      `INSERT INTO discord_command_registry (application_id, guild_id, previous, managed, applied_by)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (application_id, guild_id) DO UPDATE
         SET previous = EXCLUDED.previous, managed = EXCLUDED.managed,
             applied_at = now(), applied_by = EXCLUDED.applied_by`,
      [appId, guildId, JSON.stringify(previous), JSON.stringify(managed), 'cli:commands:apply'],
    );
  } finally {
    await client.end();
  }
}

async function loadSnapshot(appId: string, guildId: string): Promise<{ previous: CommandDefinition[]; managed: CommandDefinition[] } | null> {
  const client = new Client({ connectionString: databaseUrl() });
  await client.connect();
  try {
    const res = await client.query(
      `SELECT previous, managed FROM discord_command_registry WHERE application_id=$1 AND guild_id=$2`,
      [appId, guildId],
    );
    const row = res.rows[0];
    return row ? { previous: row.previous ?? [], managed: row.managed ?? [] } : null;
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const target = parseTarget(flag('--target'));
  if (command === 'plan' || command === 'apply') {
    const remote = await readRemote(target.appId, target.guildId);
    const plan = planCommands(MANAGED_COMMANDS, remote);
    console.log(
      JSON.stringify(
        {
          target,
          mode: command,
          managed: plan.managedNames,
          unmanaged_preserved: plan.unmanagedNames,
          to_create: plan.toCreate,
          to_update: plan.toUpdate,
          unchanged: plan.unchanged,
          noop: plan.noOp,
          applied: false,
        },
        null,
        2,
      ),
    );
    if (command === 'apply') {
      if (!apply) {
        console.error('Refusing to write without --apply');
        process.exit(2);
      }
      if (plan.noOp) {
        console.log('No changes: second apply is a no-op.');
        return;
      }
      // Snapshot the full remote list before mutating; managed definitions are stored explicitly.
      await snapshot(
        target.appId,
        target.guildId,
        remote as CommandDefinition[],
        plan.next.filter((c) => plan.managedNames.includes(c.name)),
      );
      await writeRemote(target.appId, target.guildId, plan.next);
      console.log('Applied managed guild commands.');
    }
    return;
  }
  if (command === 'list') {
    const remote = await readRemote(target.appId, target.guildId);
    console.log(JSON.stringify({ target, commands: remote.map((c) => c.name) }, null, 2));
    return;
  }
  if (command === 'rollback') {
    if (!apply) {
      console.error('Refusing to rollback without --apply');
      process.exit(2);
    }
    const snap = await loadSnapshot(target.appId, target.guildId);
    if (!snap) {
      console.error('No registration snapshot found for this target; nothing to roll back.');
      process.exit(3);
    }
    // Restore only the previously managed definitions, keeping unmanaged commands untouched.
    const remote = await readRemote(target.appId, target.guildId);
    const managedNames = new Set(MANAGED_COMMANDS.map((c) => c.name));
    const unmanaged = remote.filter((c) => typeof c.name === 'string' && !managedNames.has(c.name));
    const restore = [...(snap.previous as CommandDefinition[])].filter((c) => managedNames.has(c.name));
    await writeRemote(target.appId, target.guildId, [...unmanaged, ...restore]);
    console.log(JSON.stringify({ target, rolled_back: restore.map((c) => c.name) }, null, 2));
    return;
  }
  if (command === 'identity') {
    console.log(JSON.stringify(await fetchApplicationIdentity(botToken()), null, 2));
    return;
  }
  console.error(`Unknown command: ${command}. Use plan|apply|list|rollback|identity`);
  process.exit(2);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
