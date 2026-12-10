import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  VAULT_SECRET_PREFIX,
  VaultError,
  buildSecretName,
  createVault,
  type VaultRpcClient,
  type VaultRpcResult,
} from './vault';

const MERCHANT = '6f1c2b8a-0000-4000-8000-000000000001';
const OTHER_MERCHANT = '6f1c2b8a-0000-4000-8000-000000000002';

interface RecordedCall {
  name: string;
  args: Record<string, unknown> | undefined;
}

type Handler = (args: Record<string, unknown> | undefined) => VaultRpcResult;

/** Minimal stand-in for the supabase-js client, recording every RPC. */
function fakeClient(handlers: Record<string, Handler>): {
  client: VaultRpcClient;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const client: VaultRpcClient = {
    rpc(name, args) {
      calls.push({ name, args });
      const handler = handlers[name];
      return Promise.resolve(
        handler ? handler(args) : { data: null, error: { message: `no handler for ${name}` } },
      );
    },
  };
  return { client, calls };
}

/**
 * Replaces every console method with a collector and returns the joined log
 * output, so a test can assert that a secret never reaches a log.
 */
function captureConsole(): () => string {
  const collected: string[] = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      collected.push(
        args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '),
      );
    });
  }
  return () => collected.join('\n');
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('buildSecretName', () => {
  it('follows the documented payrata/{merchant}/{provider}/{environment}/{uuid} convention', () => {
    const name = buildSecretName(MERCHANT, 'klarna', 'sandbox');
    const parts = name.split('/');
    expect(parts).toHaveLength(5);
    expect(parts[0]).toBe(VAULT_SECRET_PREFIX);
    expect(parts[1]).toBe(MERCHANT);
    expect(parts[2]).toBe('klarna');
    expect(parts[3]).toBe('sandbox');
    expect(parts[4]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('accepts an explicit uuid (used by the tests and by rotation)', () => {
    expect(buildSecretName(MERCHANT, 'scalapay', 'production', 'abc')).toBe(
      `payrata/${MERCHANT}/scalapay/production/abc`,
    );
  });

  it('rejects a component that would forge a different path', () => {
    expect(() => buildSecretName(`${MERCHANT}/../${OTHER_MERCHANT}`, 'klarna', 'sandbox')).toThrow(
      VaultError,
    );
    expect(() => buildSecretName(MERCHANT, '', 'sandbox')).toThrow(VaultError);
  });
});

describe('createSecret', () => {
  it('requests a new secret with the conventional name and returns its id', async () => {
    const { client, calls } = fakeClient({
      vault_create_secret: () => ({ data: 'secret-id-1', error: null }),
    });

    const id = await createVault(client).createSecret(MERCHANT, 'klarna', 'sandbox', 'sk_test_abc');

    expect(id).toBe('secret-id-1');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.name).toBe('vault_create_secret');
    const name = calls[0]?.args?.p_name;
    expect(typeof name).toBe('string');
    expect(String(name).startsWith(`payrata/${MERCHANT}/klarna/sandbox/`)).toBe(true);
    expect(calls[0]?.args?.p_plaintext).toBe('sk_test_abc');
  });

  it('refuses an empty secret without contacting the database', async () => {
    const { client, calls } = fakeClient({});
    await expect(
      createVault(client).createSecret(MERCHANT, 'klarna', 'sandbox', ''),
    ).rejects.toThrow(VaultError);
    expect(calls).toHaveLength(0);
  });

  it('surfaces a database failure as a VaultError', async () => {
    const { client } = fakeClient({
      vault_create_secret: () => ({ data: null, error: { message: 'permission denied' } }),
    });
    await expect(
      createVault(client).createSecret(MERCHANT, 'klarna', 'sandbox', 'sk_test_abc'),
    ).rejects.toThrowError(/createSecret/);
  });
});

describe('readSecret', () => {
  it('returns the decrypted value', async () => {
    const { client } = fakeClient({
      vault_read_secret: () => ({ data: 'sk_test_abc', error: null }),
    });
    await expect(createVault(client).readSecret('secret-id-1')).resolves.toBe('sk_test_abc');
  });

  it('returns null when the secret no longer exists', async () => {
    const { client } = fakeClient({ vault_read_secret: () => ({ data: null, error: null }) });
    await expect(createVault(client).readSecret('gone')).resolves.toBeNull();
  });
});

describe('rotateSecret', () => {
  it('creates a replacement under the same stem with a fresh uuid', async () => {
    const oldName = `payrata/${MERCHANT}/klarna/sandbox/11111111-1111-4111-8111-111111111111`;
    const { client, calls } = fakeClient({
      vault_secret_name: () => ({ data: oldName, error: null }),
      vault_create_secret: () => ({ data: 'secret-id-2', error: null }),
    });

    const id = await createVault(client).rotateSecret('secret-id-1', 'sk_test_new');

    expect(id).toBe('secret-id-2');
    expect(calls.map((call) => call.name)).toEqual(['vault_secret_name', 'vault_create_secret']);
    const newName = String(calls[1]?.args?.p_name);
    expect(newName.startsWith(`payrata/${MERCHANT}/klarna/sandbox/`)).toBe(true);
    expect(newName).not.toBe(oldName);
    expect(calls[1]?.args?.p_plaintext).toBe('sk_test_new');
  });

  it('does not delete the superseded secret (the caller moves its reference first)', async () => {
    const { client, calls } = fakeClient({
      vault_secret_name: () => ({
        data: `payrata/${MERCHANT}/klarna/sandbox/11111111-1111-4111-8111-111111111111`,
        error: null,
      }),
      vault_create_secret: () => ({ data: 'secret-id-2', error: null }),
    });
    await createVault(client).rotateSecret('secret-id-1', 'sk_test_new');
    expect(calls.some((call) => call.name === 'vault_delete_secret')).toBe(false);
  });

  it('fails when the secret being rotated is already gone', async () => {
    const { client } = fakeClient({ vault_secret_name: () => ({ data: null, error: null }) });
    await expect(createVault(client).rotateSecret('missing', 'sk_test_new')).rejects.toThrow(
      VaultError,
    );
  });
});

describe('deleteSecret', () => {
  it('reports whether a row was removed', async () => {
    const { client } = fakeClient({ vault_delete_secret: () => ({ data: true, error: null }) });
    await expect(createVault(client).deleteSecret('secret-id-1')).resolves.toBe(true);
  });

  it('is idempotent: a repeat delete succeeds and reports false', async () => {
    let remaining = true;
    const { client } = fakeClient({
      vault_delete_secret: () => {
        const removed = remaining;
        remaining = false;
        return { data: removed, error: null };
      },
    });
    const vault = createVault(client);
    await expect(vault.deleteSecret('secret-id-1')).resolves.toBe(true);
    await expect(vault.deleteSecret('secret-id-1')).resolves.toBe(false);
  });
});

describe('plaintext discipline', () => {
  const PLAINTEXT = 'sk_test_SUPER_SECRET_VALUE_do_not_log';

  it('never writes the secret to a log across create/read/rotate/delete', async () => {
    const readLogs = captureConsole();
    const { client } = fakeClient({
      vault_create_secret: () => ({ data: 'secret-id-1', error: null }),
      vault_read_secret: () => ({ data: PLAINTEXT, error: null }),
      vault_secret_name: () => ({
        data: `payrata/${MERCHANT}/klarna/sandbox/11111111-1111-4111-8111-111111111111`,
        error: null,
      }),
      vault_delete_secret: () => ({ data: true, error: null }),
    });
    const vault = createVault(client);

    await vault.createSecret(MERCHANT, 'klarna', 'sandbox', PLAINTEXT);
    await vault.readSecret('secret-id-1');
    await vault.rotateSecret('secret-id-1', PLAINTEXT);
    await vault.deleteSecret('secret-id-1');

    expect(readLogs()).not.toContain(PLAINTEXT);
  });

  it('never puts the secret in an error message, even when the call fails', async () => {
    const readLogs = captureConsole();
    const { client } = fakeClient({
      vault_create_secret: () => ({ data: null, error: { message: 'permission denied' } }),
    });

    const failure = await createVault(client)
      .createSecret(MERCHANT, 'klarna', 'sandbox', PLAINTEXT)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(VaultError);
    expect((failure as Error).message).not.toContain(PLAINTEXT);
    expect(readLogs()).not.toContain(PLAINTEXT);
  });
});
