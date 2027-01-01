/**
 * File: tests/delivery-recovery.test.ts
 * Purpose: Recover an abandoned result delivery without a stale ACK or duplicate.
 * Backlinks: src/lib/server/runs/store.ts
 * Last: 2027-01-01
 */
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { db } from '$lib/server/db';
import { startThreadFromMessage } from '$lib/server/discord/rest';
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
