/**
 * M7 HTTP-level integration test — the `provider.connection_tested` audit event.
 *
 * This closes the last untested seam from M5. That event cannot be asserted
 * in-process: `POST /api/providers/:id/test` resolves its actor through
 * `next/headers` (the request cookies), so calling the Route Handler as a plain
 * function has no request scope to resolve. The only faithful way to exercise it
 * is over HTTP against a real server, which is what this suite does:
 *
 *   1. `next build`, then `next start` on a private port. Both require the
 *      production build output, so this suite runs LOCALLY ONLY and is skipped
 *      whenever `process.env.CI` is set — a long-lived server process is flaky on
 *      a shared CI runner, and the seam it covers is already covered indirectly
 *      by lib/providers/connection-test.test.ts.
 *   2. An isolated fixture (user, merchant, active membership, provider config)
 *      is created with the service-role key, and a placeholder Scalapay
 *      credential is stored in Vault through the caller's own client.
 *   3. `POST /api/auth/login` with the fixture user, capturing the session
 *      cookies `@supabase/ssr` writes.
 *   4. `POST /api/providers/:id/test` with those cookies.
 *   5. The route's verdict for the Scalapay provider is asserted, and exactly one
 *      `provider.connection_tested` row in `audit_logs` is asserted: attributed
 *      to the acting user, pointing at the configuration, naming Scalapay, and
 *      carrying no secret material.
 *
 * The audit row is written regardless of the connection outcome, so the test is
 * stable even if Scalapay's sandbox is briefly unreachable. Env quirks:
 * `PROVIDER_HTTP_PORT` moves the server off 3123, and `PROVIDER_HTTP_SKIP_BUILD=1`
 * reuses an existing `.next` build.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createVault } from '@payrata/security';
import type { MerchantTrack } from '@payrata/shared';

import { resolveActorContext } from '../../lib/auth/context';
import { storeCredential } from '../../lib/providers/credentials';

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? '';
const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';

/** `apps/web` — the directory `next build` / `next start` run in. */
const WEB_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const PORT = Number(process.env.PROVIDER_HTTP_PORT ?? '3123');
const BASE_URL = `http://127.0.0.1:${PORT}`;

/** Spawning a server is not something we do on a shared CI runner. */
const CI = (process.env.CI ?? '') !== '' && process.env.CI !== 'false';

const CAN_RUN = !CI && SUPABASE_URL !== '' && SUPABASE_ANON_KEY !== '' && SERVICE_ROLE_KEY !== '';

/**
 * Placeholder Scalapay key (a single Bearer API key). Deliberately not real, so
 * the route exercises the live adapter path and reports `no real credentials`.
 */
const SCALAPAY_PLAINTEXT = 'sp_sandbox_key_m7_http_placeholder_9f8e7d6c';

function assertDefined<T>(value: T | null | undefined, message: string): T {
  if (value === null || value === undefined) {
    throw new Error(message);
  }
  return value;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const admin = CAN_RUN
  ? createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    })
  : null;

function adminClient(): SupabaseClient {
  return assertDefined(admin, 'service-role client is not configured in this environment');
}

interface Fixture {
  email: string;
  password: string;
  userId: string;
  merchantId: string;
  configurationId: string;
}

describe.skipIf(!CAN_RUN)('provider connection test over HTTP (M7)', () => {
  let server: ChildProcess | null = null;
  let serverLog = '';
  let fixture: Fixture | null = null;
  const createdUserIds: string[] = [];

  function runNext(args: string[], timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn('pnpm', ['exec', 'next', ...args], {
        cwd: WEB_ROOT,
        env: process.env,
        stdio: 'ignore',
      });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`next ${args.join(' ')} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`next ${args.join(' ')} exited with code ${code}`));
        }
      });
    });
  }

  async function waitForServer(child: ChildProcess, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown = null;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`next start exited early (code ${child.exitCode})\n${serverLog}`);
      }
      try {
        // Any HTTP response means the server is listening; the status itself is
        // irrelevant (an unauthenticated request legitimately 401s).
        await fetch(`${BASE_URL}/api/auth/me`, { redirect: 'manual' });
        return;
      } catch (error) {
        lastError = error;
      }
      await delay(250);
    }
    throw new Error(`next start did not become ready: ${String(lastError)}\n${serverLog}`);
  }

  async function createFixture(): Promise<Fixture> {
    const email = `payrata.m7.http.${Date.now()}.${randomUUID().slice(0, 8)}@gmail.com`;
    const password = 'M7-http-integration-password-42bf';

    const { data: userData, error: userError } = await adminClient().auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { full_name: 'M7 HTTP' },
    });
    if (userError) {
      throw new Error(`creating the fixture user failed: ${userError.message}`);
    }
    const user = assertDefined(userData.user, 'the Auth admin API returned no user');
    createdUserIds.push(user.id);

    const { data: merchantData, error: merchantError } = await adminClient()
      .from('merchants')
      .insert({
        legal_name: 'M7 HTTP Srl',
        trading_name: 'M7 HTTP',
        country: 'IT',
        contact_email: 'm7.http@example.com',
        track: 'direct_orchestrator' satisfies MerchantTrack,
      })
      .select('id')
      .single();
    if (merchantError) {
      throw new Error(`creating the fixture merchant failed: ${merchantError.message}`);
    }
    const merchantId = assertDefined(
      (merchantData as { id: string } | null)?.id,
      'merchant insert returned no id',
    );

    const { error: membershipError } = await adminClient()
      .from('merchant_memberships')
      .insert({
        merchant_id: merchantId,
        user_id: user.id,
        role: 'owner',
        status: 'active',
        joined_at: new Date(Date.now() - 60_000).toISOString(),
      });
    if (membershipError) {
      throw new Error(`creating the fixture membership failed: ${membershipError.message}`);
    }

    const { data: configData, error: configError } = await adminClient()
      .from('merchant_provider_configs')
      .insert({
        merchant_id: merchantId,
        provider: 'scalapay',
        environment: 'sandbox',
        is_enabled: true,
        priority: 10,
      })
      .select('id')
      .single();
    if (configError) {
      throw new Error(`creating the provider configuration failed: ${configError.message}`);
    }
    const configurationId = assertDefined(
      (configData as { id: string } | null)?.id,
      'configuration insert returned no id',
    );

    // Store the credential through the fixture owner's own client so the Vault
    // wrapper's auth.uid()-based guard is satisfied (the service role is not the
    // merchant's owner and is deliberately refused).
    const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const { error: signInError } = await client.auth.signInWithPassword({ email, password });
    if (signInError) {
      throw new Error(`fixture sign-in failed: ${signInError.message}`);
    }
    await storeCredential(
      { client, vault: createVault(client) },
      await resolveActorContext(client),
      {
        merchantId,
        provider: 'scalapay',
        environment: 'sandbox',
        plaintext: SCALAPAY_PLAINTEXT,
        keyHint: 'm7 http placeholder',
      },
    );

    return { email, password, userId: user.id, merchantId, configurationId };
  }

  beforeAll(async () => {
    if (process.env.PROVIDER_HTTP_SKIP_BUILD !== '1') {
      await runNext(['build'], 300_000);
    }

    server = spawn('pnpm', ['exec', 'next', 'start', '--port', String(PORT)], {
      cwd: WEB_ROOT,
      env: { ...process.env, PORT: String(PORT) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout?.on('data', (chunk: Buffer) => {
      serverLog += chunk.toString();
    });
    server.stderr?.on('data', (chunk: Buffer) => {
      serverLog += chunk.toString();
    });

    await waitForServer(server, 60_000);
    fixture = await createFixture();
  }, 420_000);

  afterAll(async () => {
    if (server) {
      const exited = new Promise<void>((resolve) => server?.once('exit', () => resolve()));
      server.kill('SIGTERM');
      await Promise.race([exited, delay(5_000)]);
      if (server.exitCode === null) {
        server.kill('SIGKILL');
      }
    }

    if (fixture) {
      const { data } = await adminClient()
        .from('provider_credentials')
        .select('vault_secret_id')
        .eq('merchant_id', fixture.merchantId);
      const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });
      const { error } = await client.auth.signInWithPassword({
        email: fixture.email,
        password: fixture.password,
      });
      if (!error) {
        const vault = createVault(client);
        for (const row of (data ?? []) as { vault_secret_id: string }[]) {
          await vault.deleteSecret(row.vault_secret_id).catch(() => false);
        }
      }
      await adminClient().from('merchants').delete().eq('id', fixture.merchantId);
    }
    for (const userId of createdUserIds) {
      await adminClient().auth.admin.deleteUser(userId);
    }
  }, 60_000);

  it('records a provider.connection_tested audit event for the Scalapay route', async () => {
    const active = assertDefined(fixture, 'the fixture was not created');

    const loginResponse = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: active.email, password: active.password }),
      redirect: 'manual',
    });
    expect(loginResponse.status).toBe(200);

    const cookie = loginResponse.headers
      .getSetCookie()
      .map((header) => header.split(';')[0])
      .join('; ');
    expect(cookie).toContain('auth-token');

    const testResponse = await fetch(`${BASE_URL}/api/providers/${active.configurationId}/test`, {
      method: 'POST',
      headers: { cookie },
      redirect: 'manual',
    });
    expect(testResponse.status).toBe(200);

    const body = (await testResponse.json()) as {
      configuration_id: string;
      provider: string;
      environment: string;
      credential_configured: boolean;
      ok: boolean;
      reason: string | null;
      note: string;
    };
    expect(body.configuration_id).toBe(active.configurationId);
    expect(body.provider).toBe('scalapay');
    expect(body.environment).toBe('sandbox');
    expect(body.credential_configured).toBe(true);
    expect(typeof body.ok).toBe('boolean');
    // The note reflects the live adapter call, not a shape check.
    expect(body.note).toContain('Scalapay');
    // The response never echoes the secret.
    expect(JSON.stringify(body)).not.toContain(SCALAPAY_PLAINTEXT);

    const { data, error } = await adminClient()
      .from('audit_logs')
      .select('action, entity_type, entity_id, actor_user_id, metadata')
      .eq('merchant_id', active.merchantId)
      .eq('action', 'provider.connection_tested');
    expect(error).toBeNull();

    const rows = (data ?? []) as {
      action: string;
      entity_type: string | null;
      entity_id: string | null;
      actor_user_id: string | null;
      metadata: Record<string, unknown>;
    }[];
    expect(rows).toHaveLength(1);

    const row = assertDefined(rows[0], 'no provider.connection_tested audit event was written');
    expect(row.entity_type).toBe('merchant_provider_config');
    expect(row.entity_id).toBe(active.configurationId);
    expect(row.actor_user_id).toBe(active.userId);
    expect(row.metadata.provider).toBe('scalapay');
    expect(row.metadata.environment).toBe('sandbox');
    expect(typeof row.metadata.ok).toBe('boolean');
    expect(JSON.stringify(row)).not.toContain(SCALAPAY_PLAINTEXT);
  }, 60_000);
});
