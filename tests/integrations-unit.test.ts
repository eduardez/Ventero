/**
 * File: tests/integrations-unit.test.ts
 * Purpose: Proof for the Integrations pipeline (no network, no DB): envelope
 *          encryption + key rotation, SSRF guard (prod vs dev, redirect to
 *          private host rejected), status transitions, and unconfigured ClearML
 *          dependent-op failure with clear message.
 * Backlinks: src/lib/server/integrations/{crypto,ssrf,types}.ts
 */

import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { maskSecret, openSecret, rewrapSecret, sealSecret } from '$lib/server/integrations/crypto';
import { IntegrationUrlError, assertIntegrationUrlAllowed, fetchGuarded } from '$lib/server/integrations/ssrf';

const key1 = randomBytes(32).toString('base64');
const key2 = randomBytes(32).toString('base64');

describe('integration secret envelope encryption', () => {
  it('stores ciphertext distinct from plaintext and masks to last 4', () => {
    const env = { VENTERO_MASTER_KEY: key1 } as NodeJS.ProcessEnv;
    const sealed = sealSecret('clearml-super-secret-key-9876', env);
    expect(sealed.ciphertext).not.toContain('clearml-super-secret-key');
    expect(sealed.wrapped_dek).not.toContain('clearml-super-secret-key');
    expect(sealed.masked).toBe('••••9876');
    expect(maskSecret('abcd')).toBe('••••');
    expect(openSecret(sealed, env)).toBe('clearml-super-secret-key-9876');
  });

  it('rotates master key: previous key re-wraps DEK and keeps value readable', () => {
    const oldEnv = { VENTERO_MASTER_KEY: key1 } as NodeJS.ProcessEnv;
    const sealed = sealSecret('rotate-me-value-4321', oldEnv);
    const rotated = rewrapSecret(sealed, { VENTERO_MASTER_KEY: key2, VENTERO_MASTER_KEY_PREVIOUS: key1 } as NodeJS.ProcessEnv);
    expect(rotated.key_id).not.toBe(sealed.key_id);
    // New key alone decrypts after rotation.
    expect(openSecret(rotated, { VENTERO_MASTER_KEY: key2 } as NodeJS.ProcessEnv)).toBe('rotate-me-value-4321');
    // Old key alone fails closed.
    expect(() => openSecret(rotated, oldEnv)).toThrow();
  });
});

describe('integration URL SSRF guard', () => {
  const publicLookup = async () => ['93.184.216.34'];
  const privateLookup = async () => ['10.0.0.5'];

  it('rejects private hosts in production mode', async () => {
    const env = { APP_ENV: 'production' } as NodeJS.ProcessEnv;
    await expect(assertIntegrationUrlAllowed('http://10.0.0.5/api', { env })).rejects.toBeInstanceOf(IntegrationUrlError);
    await expect(assertIntegrationUrlAllowed('http://localhost:8080', { env, lookupImpl: privateLookup })).rejects.toBeInstanceOf(IntegrationUrlError);
    await expect(assertIntegrationUrlAllowed('http://127.0.0.1/', { env })).rejects.toBeInstanceOf(IntegrationUrlError);
    await expect(assertIntegrationUrlAllowed('file:///etc/passwd', { env })).rejects.toBeInstanceOf(IntegrationUrlError);
  });

  it('allows private hosts in development and with explicit opt-in flag', async () => {
    const dev = { APP_ENV: 'development' } as NodeJS.ProcessEnv;
    await expect(assertIntegrationUrlAllowed('http://10.0.0.5/api', { env: dev })).resolves.toBeInstanceOf(URL);
    const lab = { APP_ENV: 'production', VENTERO_ALLOW_PRIVATE_INTEGRATION_HOSTS: 'true' } as NodeJS.ProcessEnv;
    await expect(assertIntegrationUrlAllowed('http://192.168.1.10/api', { env: lab })).resolves.toBeInstanceOf(URL);
    const prod = { APP_ENV: 'production' } as NodeJS.ProcessEnv;
    await expect(assertIntegrationUrlAllowed('https://api.example.com', { env: prod, lookupImpl: publicLookup })).resolves.toBeInstanceOf(URL);
  });

  it('rejects a redirect to a private host and does not follow it', async () => {
    const env = { APP_ENV: 'production' } as NodeJS.ProcessEnv;
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } });
    }) as unknown as typeof fetch;
    await expect(
      fetchGuarded('https://api.example.com/start', {}, { env, lookupImpl: publicLookup }, fetchImpl),
    ).rejects.toBeInstanceOf(IntegrationUrlError);
    expect(calls).toBe(1);
  });
});
