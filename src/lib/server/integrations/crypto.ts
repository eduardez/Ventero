/**
 * File: src/lib/server/integrations/crypto.ts
 * Purpose: Envelope encryption for integration secrets. Each row has a random
 *          AES-256-GCM data key (DEK) wrapped by the env-only master key
 *          (VENTERO_MASTER_KEY, 32-byte base64); the value is encrypted with
 *          the DEK. Previous master key (VENTERO_MASTER_KEY_PREVIOUS) lets a
 *          rotation re-wrap DEKs without downtime. Plaintext never leaves this
 *          module except to server-side callers.
 * Backlinks: src/lib/server/integrations/store.ts
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export class IntegrationSecretError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntegrationSecretError';
  }
}

export interface MasterKey {
  id: string;
  key: Buffer;
}

function parseKey(raw: string | undefined, name: string): MasterKey | null {
  const value = (raw ?? '').trim();
  if (!value) return null;
  let bytes: Buffer;
  try {
    bytes = Buffer.from(value, 'base64');
  } catch {
    throw new IntegrationSecretError(`${name} must be base64`);
  }
  if (bytes.length !== 32) {
    throw new IntegrationSecretError(`${name} must decode to 32 bytes`);
  }
  // Key id is a short digest identifier, never the key itself.
  const id = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
  return { id, key: bytes };
}

/** Current master key from env. Missing/invalid fails closed. */
export function currentMasterKey(env: NodeJS.ProcessEnv = process.env): MasterKey {
  const key = parseKey(env.VENTERO_MASTER_KEY, 'VENTERO_MASTER_KEY');
  if (!key) throw new IntegrationSecretError('VENTERO_MASTER_KEY is not configured');
  return key;
}

/** Previous master key (optional) accepted for decryption during rotation. */
export function previousMasterKey(env: NodeJS.ProcessEnv = process.env): MasterKey | null {
  return parseKey(env.VENTERO_MASTER_KEY_PREVIOUS, 'VENTERO_MASTER_KEY_PREVIOUS');
}

function keyById(id: string, env: NodeJS.ProcessEnv): MasterKey | null {
  const current = parseKey(env.VENTERO_MASTER_KEY, 'VENTERO_MASTER_KEY');
  if (current && current.id === id) return current;
  const previous = previousMasterKey(env);
  if (previous && previous.id === id) return previous;
  return null;
}

function encrypt(key: Buffer, plaintext: Buffer): { iv: string; tag: string; ciphertext: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

function decrypt(key: Buffer, iv: string, tag: string, ciphertext: string): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()]);
}

export function maskSecret(value: string): string {
  const trimmed = value;
  if (trimmed.length <= 4) return '••••';
  return `••••${trimmed.slice(-4)}`;
}

export interface SealedSecret {
  key_id: string;
  masked: string;
  wrapped_dek: string;
  wrapped_dek_iv: string;
  wrapped_dek_tag: string;
  ciphertext: string;
  ciphertext_iv: string;
  ciphertext_tag: string;
}

/** Seal one plaintext under a fresh DEK wrapped by the current master key. */
export function sealSecret(plaintext: string, env: NodeJS.ProcessEnv = process.env): SealedSecret {
  const master = currentMasterKey(env);
  const dek = randomBytes(32);
  const wrapped = encrypt(master.key, dek);
  const payload = encrypt(dek, Buffer.from(plaintext, 'utf8'));
  const sealed: SealedSecret = {
    key_id: master.id,
    masked: maskSecret(plaintext),
    wrapped_dek: wrapped.ciphertext,
    wrapped_dek_iv: wrapped.iv,
    wrapped_dek_tag: wrapped.tag,
    ciphertext: payload.ciphertext,
    ciphertext_iv: payload.iv,
    ciphertext_tag: payload.tag,
  };
  return sealed;
}

/** Open a sealed secret using the key matching its key_id (current or previous). */
export function openSecret(sealed: SealedSecret, env: NodeJS.ProcessEnv = process.env): string {
  const master = keyById(sealed.key_id, env);
  if (!master) {
    throw new IntegrationSecretError(
      `master key ${sealed.key_id} is not available (set VENTERO_MASTER_KEY or VENTERO_MASTER_KEY_PREVIOUS)`,
    );
  }
  const dek = decrypt(master.key, sealed.wrapped_dek_iv, sealed.wrapped_dek_tag, sealed.wrapped_dek);
  const plaintext = decrypt(dek, sealed.ciphertext_iv, sealed.ciphertext_tag, sealed.ciphertext);
  return plaintext.toString('utf8');
}

/** Re-wrap a DEK under the current master key without touching the value. */
export function rewrapSecret(sealed: SealedSecret, env: NodeJS.ProcessEnv = process.env): SealedSecret {
  const current = currentMasterKey(env);
  if (sealed.key_id === current.id) return sealed;
  const old = keyById(sealed.key_id, env);
  if (!old) throw new IntegrationSecretError(`master key ${sealed.key_id} is not available for rotation`);
  const dek = decrypt(old.key, sealed.wrapped_dek_iv, sealed.wrapped_dek_tag, sealed.wrapped_dek);
  const wrapped = encrypt(current.key, dek);
  return {
    ...sealed,
    key_id: current.id,
    wrapped_dek: wrapped.ciphertext,
    wrapped_dek_iv: wrapped.iv,
    wrapped_dek_tag: wrapped.tag,
  };
}
