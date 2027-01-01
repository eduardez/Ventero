/**
 * File: tests/delivery-recovery.test.ts
 * Purpose: Recover an abandoned result delivery without a stale ACK or duplicate,
 *          and coalesce duplicate/backlogged run deliveries deterministically.
 * Backlinks: src/lib/server/runs/delivery.ts, src/lib/server/runs/store.ts
 * Last: 2027-01-01
 */
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { db } from '$lib/server/db';
import { startThreadFromMessage } from '$lib/server/discord/rest';
import { drainRunDeliveries } from '$lib/server/runs/delivery';
import { claimNextDelivery, markDeliverySent, markDeliveryRetry } from '$lib/server/runs/store';

it('recovers only the original Discord message thread after an ambiguous create', async () => {
  const fetchImpl = (async (input, init) => {
    if (init?.method === 'POST') return Response.json({ code: 160004 }, { status: 400 });
    if (String(input).endsWith('/channels/123')) return Response.json({ id: '123', parent_id: '456' });
    throw new Error('unexpected lookup');
  }) as typeof fetch;
  await expect(startThreadFromMessage('test', '456', '123', 'run', fetchImpl)).resolves.toMatchObject({ id: '123' });
  await expect(startThreadFromMessage('test', '999', '123', 'run', fetchImpl)).rejects.toMatchObject({ status: 400 });
});
it('reclaims expired result leases and fences the old worker', async (ctx) => {
  const pg = db.$client;
  try { await pg.query('select 1'); } catch { return ctx.skip(); }
  const run = randomUUID();
  // Use a past clock to avoid taking any unrelated, currently due test jobs.
  const at = new Date('2001-01-01T00:00:00Z');
  await pg.query(`insert into run_deliveries (run_id, seq, destination, kind, next_attempt_at)
    values ($1,1,'discord.parent','summary',$2),($1,1,'discord.thread','summary',$2)`, [run, at]);
  try {
    const first = await claimNextDelivery('first', at);
    expect(first?.run_id).toBe(run);
    expect(first?.destination).toBe('discord.parent');
    expect(await claimNextDelivery('other', at)).toBeNull();
    const later = new Date(at.getTime() + 61_000);
    const recovered = await claimNextDelivery('second', later);
    expect(recovered?.id).toBe(first!.id);
    await markDeliverySent(recovered!, 'parent-1');
    await markDeliveryRetry(first!, 'late timeout', later);
    expect((await claimNextDelivery('third', later))?.destination).toBe('discord.thread');
    const { rows } = await pg.query('select status,remote_id from run_deliveries where id=$1', [first!.id]);
    expect(rows).toEqual([{ status: 'sent', remote_id: 'parent-1' }]);
  } finally {
    await pg.query('delete from run_deliveries where run_id=$1', [run]);
  }
});

async function dbReady(): Promise<boolean> {
  try {
    await db.$client.query('select 1');
    return true;
  } catch {
    return false;
  }
}

const envKeys = [
  'APP_ENV',
  'DISCORD_INTERACTIONS_ENABLED',
  'DISCORD_PUBLIC_KEY',
  'DISCORD_BOT_TOKEN',
  'DISCORD_CLIENT_ID',
  'DISCORD_GUILD_ID',
  'DISCORD_ALLOWED_CHANNEL_IDS',
  'DISCORD_ROLE_ADMIN',
  'DISCORD_ROLE_RESEARCHER',
] as const;
const savedEnv: Partial<Record<(typeof envKeys)[number], string | undefined>> = {};
function setDeliveryEnv() {
  const values: Record<(typeof envKeys)[number], string> = {
    APP_ENV: 'development',
    DISCORD_INTERACTIONS_ENABLED: 'true',
    DISCORD_PUBLIC_KEY: 'aa'.repeat(32),
    DISCORD_BOT_TOKEN: 'bot-token-placeholder',
    DISCORD_CLIENT_ID: '123456789012345678',
    DISCORD_GUILD_ID: '223456789012345678',
    DISCORD_ALLOWED_CHANNEL_IDS: '523456789012345678',
    DISCORD_ROLE_ADMIN: '323456789012345678',
    DISCORD_ROLE_RESEARCHER: '423456789012345678',
  };
  for (const key of envKeys) {
    savedEnv[key] = process.env[key];
    process.env[key] = values[key];
  }
}
function restoreDeliveryEnv() {
  for (const key of envKeys) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

async function seedRun(id: string): Promise<void> {
  const at = new Date('2001-01-01T00:00:00Z');
  await db.$client.query(
    `insert into runs (id, display_id, project, guild_id, channel_id, requester_id, interaction_id,
       execution_mode, admission_state, execution_state, repository_id, repo, pr_number,
       head_sha, base_sha, pr_url, profile_name, profile_version, profile_digest, thread_name,
       created_at, updated_at, terminal_at)
     values ($1, $2, 'vitest-delivery', '223456789012345678', '523456789012345678', '1', 'vitest-delivery',
       'simulation', 'ADMITTED', 'COMPLETED', '101', 'example/delivery', 1,
       repeat('a', 40), repeat('b', 40), 'https://github.com/example/delivery/pull/1', 'smoke', '1.0.0', repeat('c', 64), 'vitest-delivery',
       $3, $3, $3)`,
    [id, `V-DELIVERY-${id.slice(0, 8)}`, at],
  );
}

function fakeDiscord(seedMessages: Array<{ id: string; nonce?: string; channel_id: string }>) {
  let nextId = 1000;
  const messages: Array<{ id: string; nonce?: string; channel_id: string; content?: string }> = [...seedMessages];
  const posts: Array<{ channel: string; nonce?: string; content: string }> = [];
  const edits: Array<{ channel: string; message: string; content: string }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const channelMatch = u.match(/\/channels\/(\d+)\/messages/);
    if (method === 'GET' && /\/messages\?/.test(u)) {
      const channel = u.match(/\/channels\/(\d+)/)?.[1];
      return Response.json(messages.filter((m) => m.channel_id === channel));
    }
    if (method === 'POST' && /\/messages$/.test(u)) {
      const channel = channelMatch?.[1] ?? '';
      const nonce = typeof body.nonce === 'string' ? body.nonce.slice(0, 25) : undefined;
      const existing = nonce ? messages.find((m) => m.channel_id === channel && m.nonce === nonce) : undefined;
      if (existing) return Response.json(existing);
      const msg = { id: String(++nextId), nonce, channel_id: channel, content: String(body.content ?? '') };
      messages.push(msg);
      posts.push({ channel, nonce, content: msg.content });
      return Response.json(msg);
    }
    if (method === 'PATCH' && /\/messages\/\d+$/.test(u)) {
      const channel = channelMatch?.[1] ?? '';
      const id = u.split('/').pop()!;
      edits.push({ channel, message: id, content: String(body.content ?? '') });
      return Response.json({ id });
    }
    if (method === 'GET' && /\/channels\/\d+$/.test(u)) return Response.json({ id: u.split('/').pop(), thread_metadata: { archived: false } });
    if (method === 'PUT' && /\/thread-members\/@me$/.test(u)) return new Response(null, { status: 204 });
    throw new Error(`unexpected discord ${method} ${u}`);
  }) as typeof fetch;
  return { fetchImpl, posts, edits, messages };
}

it('posts one terminal thread message for duplicate terminal delivery rows', async (ctx) => {
  if (!(await dbReady())) return ctx.skip();
  setDeliveryEnv();
  const runId = randomUUID();
  const at = new Date('2001-01-01T00:00:00Z');
  const threadId = '523456789012345678';
  await seedRun(runId);
  await db.$client.query(
    `insert into run_events (run_id, seq, kind, detail, created_at)
     values ($1,1,'run.authorized','{}',$2),($1,2,'run.completed','{"state":"COMPLETED"}',$2)`,
    [runId, at],
  );
  await db.$client.query(
    `insert into run_deliveries (run_id, seq, destination, kind, status, next_attempt_at, created_at, updated_at)
     values ($1,2,'discord.thread','terminal','pending',$2,$2,$2),
            ($1,2,'discord.thread','milestone','pending',$2,$2,$2)`,
    [runId, at],
  );
  // Give the run a thread so the delivery only posts, never creates.
  await db.$client.query('update runs set thread_id=$2 where id=$1', [runId, threadId]);
  const discord = fakeDiscord([{ id: 'existing', channel_id: threadId }]);
  try {
    await drainRunDeliveries(10, { fetchImpl: discord.fetchImpl });
    expect(discord.posts.filter((p) => p.channel === threadId)).toHaveLength(1);
    const rows = await db.$client.query(
      `select seq, kind, status, remote_id from run_deliveries where run_id=$1 and destination='discord.thread' order by created_at, seq, kind`,
      [runId],
    );
    expect(rows.rows.every((r: { status: string }) => r.status === 'sent')).toBe(true);
    expect(rows.rows[0].remote_id).toBeTruthy();
  } finally {
    restoreDeliveryEnv();
    await db.$client.query('delete from run_deliveries where run_id=$1', [runId]);
    await db.$client.query('delete from run_events where run_id=$1', [runId]);
    await db.$client.query('delete from runs where id=$1', [runId]);
  }
});

it('does not post queued backlog milestones as COMPLETED after run completion', async (ctx) => {
  if (!(await dbReady())) return ctx.skip();
  setDeliveryEnv();
  const runId = randomUUID();
  const at = new Date('2001-01-01T00:00:00Z');
  const threadId = '523456789012345678';
  await seedRun(runId);
  await db.$client.query(
    `insert into run_events (run_id, seq, kind, detail, created_at)
     values ($1,1,'run.authorized','{}',$2),($1,2,'run.queued','{}',$2),($1,3,'run.completed','{"state":"COMPLETED"}',$2)`,
    [runId, at],
  );
  await db.$client.query(
    `insert into run_deliveries (run_id, seq, destination, kind, status, next_attempt_at, created_at, updated_at)
     values ($1,1,'discord.thread','summary','pending',$2,$2,$2),
            ($1,2,'discord.thread','milestone','pending',$2,$2,$2),
            ($1,3,'discord.thread','terminal','pending',$2,$2,$2)`,
    [runId, at],
  );
  await db.$client.query('update runs set thread_id=$2 where id=$1', [runId, threadId]);
  const discord = fakeDiscord([]);
  try {
    await drainRunDeliveries(10, { fetchImpl: discord.fetchImpl });
    const completed = discord.posts.filter((p) => p.content.includes('COMPLETED'));
    expect(completed).toHaveLength(1);
    expect(discord.posts).toHaveLength(3);
    expect(discord.posts.map((p) => p.nonce)).toEqual([
      `vrun-${runId.slice(0, 16)}-t1`,
      `vrun-${runId.slice(0, 16)}-t2`,
      `vrun-${runId.slice(0, 16)}-end`,
    ]);
  } finally {
    restoreDeliveryEnv();
    await db.$client.query('delete from run_deliveries where run_id=$1', [runId]);
    await db.$client.query('delete from run_events where run_id=$1', [runId]);
    await db.$client.query('delete from runs where id=$1', [runId]);
  }
});

it('hashes long sequence nonces within Discord 25-char limit without collisions', async (ctx) => {
  if (!(await dbReady())) return ctx.skip();
  setDeliveryEnv();
  const runId = randomUUID();
  const at = new Date('2001-01-01T00:00:00Z');
  const threadId = '523456789012345678';
  await seedRun(runId);
  await db.$client.query(
    `insert into run_events (run_id, seq, kind, detail, created_at)
     values ($1,100,'run.queued','{}',$2),($1,101,'run.queued','{}',$2)`,
    [runId, at],
  );
  await db.$client.query(
    `insert into run_deliveries (run_id, seq, destination, kind, status, next_attempt_at, created_at, updated_at)
     values ($1,100,'discord.thread','milestone','pending',$2,$2,$2),
            ($1,101,'discord.thread','milestone','pending',$2,$2,$2)`,
    [runId, at],
  );
  await db.$client.query('update runs set thread_id=$2 where id=$1', [runId, threadId]);
  const discord = fakeDiscord([]);
  try {
    await drainRunDeliveries(10, { fetchImpl: discord.fetchImpl });
    expect(discord.posts).toHaveLength(2);
    for (const post of discord.posts) expect(post.nonce!.length).toBeLessThanOrEqual(25);
    expect(discord.posts[0].nonce).not.toBe(discord.posts[1].nonce);
  } finally {
    restoreDeliveryEnv();
    await db.$client.query('delete from run_deliveries where run_id=$1', [runId]);
    await db.$client.query('delete from run_events where run_id=$1', [runId]);
    await db.$client.query('delete from runs where id=$1', [runId]);
  }
});
