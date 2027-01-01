/**
 * File: src/routes/api/v1/discord/interactions/+server.ts
 * Purpose: Thin signed Discord HTTP interactions endpoint. Verifies Ed25519
 *          signature over the exact raw body before JSON parsing, answers
 *          signed PING, and delegates commands/components to the orchestrator.
 * Backlinks: src/lib/server/discord/{signature,config,interactions}.ts,
 *            tests/discord-interactions.test.ts, docs/discord/arquitectura.md
 * Last: 2027-01-01
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
  DiscordConfigError,
  discordBotConfig,
} from '$lib/server/discord/config';
import { verifyDiscordSignature } from '$lib/server/discord/signature';
import {
  configErrorResponse,
  processInteraction,
  type DiscordInteraction,
} from '$lib/server/discord/interactions';

export const POST: RequestHandler = async ({ request }) => {
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  const rawBody = await request.text();
  let config;
  try {
    config = discordBotConfig();
  } catch (e) {
    if (e instanceof DiscordConfigError) {
      return json({ error: e.message }, { status: e.status });
    }
    return json({ error: 'interaction service unavailable' }, { status: 500 });
  }

  const signature = request.headers.get('x-signature-ed25519');
  const timestamp = request.headers.get('x-signature-timestamp');
  const verified = verifyDiscordSignature({
    publicKeyHex: config.publicKey,
    signatureHex: signature,
    timestamp,
    rawBody,
  });
  if (!verified.ok) {
    const status = verified.reason === 'invalid' ? 401 : verified.reason === 'stale' ? 401 : 401;
    return json({ error: `signature ${verified.reason}` }, { status });
  }

  let interaction: DiscordInteraction;
  try {
    interaction = JSON.parse(rawBody) as DiscordInteraction;
  } catch {
    return json({ error: 'invalid JSON body' }, { status: 400 });
  }
  if (!interaction || typeof interaction !== 'object' || typeof interaction.id !== 'string') {
    return json({ error: 'invalid interaction payload' }, { status: 400 });
  }

  try {
    const result = await processInteraction(rawBody, interaction);
    return json(result.body, { status: result.status });
  } catch (e) {
    const failure = configErrorResponse(e);
    return json(failure.body, { status: failure.status });
  }
};
