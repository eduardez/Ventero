/**
 * File: tests/discord-commands.test.ts
 * Purpose: Offline proof for guild command planning: first apply creates the
 *          managed `/ventero` command, second apply is a no-op, unmanaged guild
 *          commands are preserved verbatim, and changed managed definitions
 *          are detected for update.
 * Backlinks: src/lib/server/discord/commands.ts, scripts/discord/commands.ts,
 *            docs/discord/comandos.md
 * Last: 2027-01-01
 */

import { describe, expect, it } from 'vitest';
import { MANAGED_COMMANDS, normalizeCommand, planCommands } from '$lib/server/discord/commands';

describe('guild command registration plan', () => {
  it('creates managed commands on an empty guild list', () => {
    const plan = planCommands(MANAGED_COMMANDS, []);
    expect(plan.toCreate).toEqual(['ventero']);
    expect(plan.toUpdate).toEqual([]);
    expect(plan.noOp).toBe(false);
    expect(plan.next.map((c) => c.name)).toEqual(['ventero']);
  });

  it('is a no-op when the remote command matches the managed definition', () => {
    const remote = MANAGED_COMMANDS.map((c) => normalizeCommand(c));
    const plan = planCommands(MANAGED_COMMANDS, remote);
    expect(plan.noOp).toBe(true);
    expect(plan.unchanged).toEqual(['ventero']);
    expect(plan.toCreate).toEqual([]);
    expect(plan.toUpdate).toEqual([]);
  });

  it('preserves unmanaged guild commands and detects drift', () => {
    const remote = [
      { name: 'other-tool', description: 'unrelated', type: 1 },
      { name: 'ventero', description: 'stale description', type: 1, options: [] },
    ];
    const plan = planCommands(MANAGED_COMMANDS, remote);
    expect(plan.unmanagedNames).toEqual(['other-tool']);
    expect(plan.toUpdate).toEqual(['ventero']);
    expect(plan.toCreate).toEqual([]);
    expect(plan.next.map((c) => c.name)).toEqual(['other-tool', 'ventero']);
    expect(plan.next[0]).toEqual(remote[0]);
  });

  it('declares the full managed subcommand surface', () => {
    const names = MANAGED_COMMANDS[0]?.options?.map((o) => o.name) ?? [];
    for (const sub of ['ping', 'whoami', 'templates', 'preview', 'help', 'jobs', 'status', 'cancel', 'results', 'submit', 'run', 'rerun']) {
      expect(names).toContain(sub);
    }
  });
});
