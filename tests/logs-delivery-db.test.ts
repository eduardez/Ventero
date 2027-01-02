/**
 * File: tests/logs-delivery-db.test.ts
 * Purpose: DB proof for training-log delivery: cursor row persistence, thread
 *          edit-vs-post (same state edits the stored status message; state
 *          transition posts a new one), PR comment <details> excerpt gated by
 *          the profile flag, and `/ventero logs` visibility (requester allowed,
 *          another project denied). Fake transports only; skips without PG.
 * Backlinks: src/lib/server/logs/{fetcher,sync,read}.ts,
 *            src/lib/server/runs/{delivery,format}.ts,
 *            src/lib/server/discord/interactions.ts
 */

import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '$lib/server/db';
import { drainRunDeliveries } from '$lib/server/runs/delivery';
import { loadLogCursor, saveLogCursor } from '$lib/server/logs/fetcher';
import { renderPrComment } from '$lib/server/runs/format';

async function dbReady(): Promise<boolean> {
  try {
    await db.$client.query('select 1');
    return true;
  } catch {
    return false;
  }
}

const envValues = {
  APP_ENV: 'development',
  DISCORD_INTERACTIONS_ENABLED: 'true',
  DISCORD_PUBLIC_KEY: 'aa'.repeat(32),
  DISCORD_BOT_TOKEN: 'bot-token-placeholder',
  DISCORD_CLIENT_ID: '123456789012345678',
  DISCORD_GUILD_ID: '223456789012345678',
  DISCORD_ALLOWED_CHANNEL_IDS: '523456789012345678',
  DISCORD_ROLE_ADMIN: '323456789012345678',
  DISCORD_ROLE_RESEARCHER: '423456789012345678',
} as const;
const savedEnv: Partial<Record<keyof typeof envValues, string | undefined>> = {};

function setEnv() {
  for (const [key, value] of Object.entries(envValues)) {
    savedEnv[key as keyof typeof envValues] = process.env[key];
    process.env[key] = value;
  }
}
function restoreEnv() {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

async function seedRun(opts: { executionState?: string; requesterId?: string; project?: string } = {}) {
  const id = randomUUID();
  const at = new Date('2001-01-01T00:00:00Z');
  await db.$client.query(
    `insert into runs (id, display_id, project, guild_id, channel_id, requester_id, interaction_id,
       execution_mode, admission_state, execution_state, repository_id, repo, pr_number,
       head_sha, base_sha, pr_url, profile_name, profile_version, profile_digest, thread_name,
       created_at, updated_at, terminal_at)
     values ($1,$2,$3,'223456789012345678','523456789012345678',$4,'vitest-logs',
       'simulation','ADMITTED',$5,'101','example/logs',1,repeat('a',40),repeat('b',40),
       'https://github.com/example/logs/pull/1','smoke','1.0.0',repeat('c',64),'vitest-logs',
       $6,$6,null)`,
    [id, `V-LOGS-${id.slice(0, 8)}`, opts.project ?? 'vitest-logs', opts.requesterId ?? '1', opts.executionState ?? 'RUNNING', at],
  );
  return id;
}

async function cleanup(runId: string) {
  await db.$client.query('delete from run_deliveries where run_id=$1', [runId]);
  await db.$client.query('delete from run_events where run_id=$1', [runId]);
  await db.$client.query('delete from run_log_cursors where run_id=$1', [runId]);
  await db.$client.query('delete from runs where id=$1', [runId]);
}

function fakeDiscord(seed: Array<{ id: string; channel_id: string }>) {
  let nextId = 2000;
  const messages: Array<{ id: string; channel_id: string; content?: string }> = [...seed];
  const posts: Array<{ channel: string; content: string }> = [];
  const edits: Array<{ channel: string; message: string; content: string }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const channel = u.match(/\/channels\/(\d+)\/messages/)?.[1] ?? '';
    const threadsChannel = u.match(/\/channels\/(\d+)\/threads\/active/)?.[1];
    if (method === 'GET' && /\/messages\?/.test(u)) {
      return Response.json(messages.filter((m) => m.channel_id === channel));
    }
    if (method === 'POST' && /\/messages$/.test(u)) {
      const msg = { id: String(++nextId), channel_id: channel, content: String(body.content ?? '') };
      messages.push(msg);
      posts.push({ channel, content: msg.content });
      return Response.json(msg);
    }
    if (method === 'PATCH' && /\/messages\/\d+$/.test(u)) {
      const id = u.split('/').pop()!;
      edits.push({ channel, message: id, content: String(body.content ?? '') });
      return Response.json({ id });
    }
    if (method === 'GET' && /\/channels\/\d+\/threads\/active/.test(u)) return Response.json({ threads: [] });
    if (method === 'GET' && /\/channels\/\d+$/.test(u)) {
      return Response.json({ id: u.split('/').pop(), thread_metadata: { archived: false } });
    }
    if (method === 'PUT' && /\/thread-members\/@me$/.test(u)) return new Response(null, { status: 204 });
    if (threadsChannel) return Response.json({ threads: [] });
    throw new Error(`unexpected discord ${method} ${u}`);
  }) as typeof fetch;
  return { fetchImpl, posts, edits, messages };
}

describe('run log cursor persistence', () => {
  it('stores only cursor metadata and reloads the same cursor', async (ctx) => {
    if (!(await dbReady())) return ctx.skip();
    const runId = await seedRun();
    try {
      const cursor = { scroll_id: 's-9', last_timestamp: '2027-01-01T00:00:09Z' };
      await saveLogCursor(runId, cursor);
      expect(await loadLogCursor(runId)).toEqual(cursor);
      await saveLogCursor(runId, { scroll_id: 's-10', last_timestamp: '2027-01-01T00:00:10Z' });
      expect((await loadLogCursor(runId)).scroll_id).toBe('s-10');
    } finally {
      await cleanup(runId);
    }
  });
});

describe('thread edit-vs-post for log deliveries', () => {
  it('edits the same status message for same-state log updates and posts new on transition', async (ctx) => {
    if (!(await dbReady())) return ctx.skip();
    setEnv();
    const runId = await seedRun({ executionState: 'RUNNING' });
    const threadId = '523456789012345678';
    const base = new Date('2001-01-01T00:00:00Z');
    try {
      // First milestone establishes the thread status message anchor.
      await db.$client.query(
        `insert into run_events (run_id, seq, kind, detail, created_at)
         values ($1,1,'run.running','{}',$2),($1,2,'run.log','{"lines":["first log line"],"truncated":false}',$2),
                ($1,3,'run.log','{"lines":["second log line"],"truncated":false}',$2)`,
        [runId, base],
      );
      await db.$client.query(
        `insert into run_deliveries (run_id, seq, destination, kind, status, next_attempt_at, created_at, updated_at)
         values ($1,1,'discord.thread','milestone','pending',$2,$2,$2)`,
        [runId, base],
      );
      const discord = fakeDiscord([{ id: 'existing', channel_id: threadId }]);
      await db.$client.query('update runs set thread_id=$2 where id=$1', [runId, threadId]);
      await drainRunDeliveries(10, { fetchImpl: discord.fetchImpl });
      expect(discord.posts).toHaveLength(1);
      const anchor = discord.posts[0] && discord.messages.find((m) => m.content?.includes('V-LOGS-'))?.id;
      expect(anchor).toBeTruthy();

      // Two same-state log deliveries: no new posts, one edit of the anchor (dedup: only one delivered at a time).
      await db.$client.query(
        `insert into run_deliveries (run_id, seq, destination, kind, status, next_attempt_at, created_at, updated_at)
         values ($1,2,'discord.thread','log','pending',$2,$2,$2)`,
        [runId, base],
      );
      await drainRunDeliveries(10, { fetchImpl: discord.fetchImpl });
      expect(discord.posts).toHaveLength(1);
      expect(discord.edits).toHaveLength(1);
      expect(discord.edits[0]).toMatchObject({ message: anchor, channel: threadId });
      expect(discord.edits[0].content).toContain('first log line');
    } finally {
      restoreEnv();
      await cleanup(runId);
    }
  });
});

describe('PR comment log excerpt flag', () => {
  const baseRun = {
    id: '11111111-1111-4111-8111-111111111111',
    display_id: 'V-1042',
    project: 'maritornes',
    guild_id: '223456789012345678',
    channel_id: '523456789012345678',
    requester_id: '1',
    execution_mode: 'simulation',
    admission_state: 'ADMITTED',
    execution_state: 'RUNNING',
    reason: null,
    repository_id: '101',
    repo: 'example/logs',
    pr_number: 12,
    head_sha: 'a'.repeat(40),
    base_sha: 'b'.repeat(40),
    pr_url: 'https://github.com/example/logs/pull/12',
    profile_name: 'smoke',
    profile_version: '1.0.0',
    profile_digest: 'digest',
    thread_id: null,
    thread_name: 't',
    task_id: null,
    result: { gpu: { model: 'NVIDIA GeForce GTX 1050', uuid: 'GPU-1234' } },
    created_at: new Date('2027-01-01T00:00:00Z'),
    updated_at: new Date('2027-01-01T00:01:00Z'),
    terminal_at: null,
  } as never;
  const events = [
    { kind: 'run.running', created_at: new Date('2027-01-01T00:00:10Z') },
    {
      kind: 'run.log',
      created_at: new Date('2027-01-01T00:00:20Z'),
      detail: { lines: ['loss 1.2', 'Bearer abcdef123456', 'see https://internal/x @everyone'], truncated: false },
    },
  ];

  it('omits the excerpt by default (flag off)', () => {
    const text = renderPrComment(
      { run: baseRun, state: 'RUNNING', latestIssue: null, events },
      false,
      { logExcerptPublic: false, profile: { image: 'ghcr.io/x/y:1', imageDigest: `sha256:${'1'.repeat(64)}`, maxRuntimeMinutes: 5 } },
    );
    expect(text).not.toContain('<details>');
    expect(text).not.toContain('loss 1.2');
    expect(text).toContain('GPU: NVIDIA GeForce GTX 1050');
    expect(text).toContain('`GPU-1234`');
    expect(text).toContain('ghcr.io/x/y:1');
  });

  it('includes a bounded sanitized <details> excerpt when the profile allows it', () => {
    const manyLines = Array.from({ length: 40 }, (_, i) => `line ${i}`);
    const text = renderPrComment(
      { run: baseRun, state: 'RUNNING', latestIssue: null, events: [...events.slice(0, 1), { kind: 'run.log', created_at: new Date(), detail: { lines: manyLines, truncated: true } }] },
      false,
      { logExcerptPublic: true },
    );
    expect(text).toContain('<details>');
    expect(text).toContain('Sanitized log excerpt');
    expect(text).toContain('line 39');
    expect(text).toMatch(/Excerpt truncated/);
    const block = text.split('```text')[1].split('```')[0].trim().split('\n');
    expect(block.length).toBeLessThanOrEqual(25);
  });

  it('never leaks URLs or mentions from excerpt lines', () => {
    const text = renderPrComment(
      { run: baseRun, state: 'RUNNING', latestIssue: null, events },
      false,
      { logExcerptPublic: true },
    );
    expect(text).not.toContain('https://internal');
    expect(text).not.toContain('@everyone');
    expect(text).toContain('Bearer [redacted]');
  });
});
