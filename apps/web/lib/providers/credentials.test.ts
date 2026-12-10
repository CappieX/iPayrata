/**
 * Unit tests for the provider credential service.
 *
 * The live properties of M5 (Vault encryption, RLS cross-tenant isolation) are
 * asserted against a real database in tests/integration/providers-vault.test.ts.
 * What is asserted here is the service's own logic, which must hold no matter
 * what the database does:
 *
 *   * authorization happens BEFORE any I/O — the caller's membership is checked
 *     first, so a cross-merchant call never even reaches the database;
 *   * the write sequence is safe (create secret -> move reference -> destroy old);
 *   * a rejected write leaves no orphan secret behind;
 *   * the credential value never reaches an audit row or a return value.
 *
 * The Supabase client is faked because the point is the service's control flow,
 * not PostgREST.
 */
import { randomUUID } from 'node:crypto';

import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi, type Mock } from 'vitest';

import type { MerchantRole } from '@payrata/shared';
import type { Vault } from '@payrata/security';

import type { ActorContext, MerchantMembership } from '../auth/context';
import { getCredential, rotateCredential, storeCredential } from './credentials';

const MERCHANT_A = 'aaaaaaaa-0000-0000-0000-00000000000a';
const MERCHANT_B = 'bbbbbbbb-0000-0000-0000-00000000000b';
const USER_ID = '11111111-0000-0000-0000-000000000001';

/** A plausible credential value; asserted absent wherever it must not appear. */
const PLAINTEXT = 'sk_test_51H8xQ2eZvKYlo2CwAbCdEf';

// ---------------------------------------------------------------------------
// Actor context
// ---------------------------------------------------------------------------

function membership(merchantId: string, role: MerchantRole): MerchantMembership {
  return {
    merchantId,
    role,
    track: 'direct_orchestrator',
    legalName: 'Test Srl',
    tradingName: 'Test',
    joinedAt: null,
  };
}

function contextFor(role: MerchantRole | null, merchantId = MERCHANT_A): ActorContext {
  const memberships = role === null ? [] : [membership(merchantId, role)];
  return {
    userId: USER_ID,
    email: 'owner@example.com',
    profile: { id: USER_ID, email: 'owner@example.com', fullName: null, isActive: true },
    isPlatformAdmin: false,
    memberships,
    activeMerchant: memberships[0] ?? null,
  };
}

// ---------------------------------------------------------------------------
// Minimal PostgREST stand-in
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

interface FakeResult {
  data: unknown;
  error: { message: string } | null;
}

interface QueryState {
  filters: [string, unknown][];
  operation: 'select' | 'insert' | 'update';
  payload: Row | null;
}

interface FakeQuery extends PromiseLike<FakeResult> {
  select(): FakeQuery;
  insert(payload: Row): FakeQuery;
  update(payload: Row): FakeQuery;
  eq(column: string, value: unknown): FakeQuery;
  order(): FakeQuery;
  single(): Promise<FakeResult>;
  maybeSingle(): Promise<FakeResult>;
}

async function execute(
  db: FakeDb,
  table: string,
  state: QueryState,
  mode: 'single' | 'maybe' | 'many',
): Promise<FakeResult> {
  const rows = db.rows(table);

  if (state.operation === 'insert') {
    if (db.failInsert) {
      return { data: null, error: { message: 'insert rejected' } };
    }
    const row: Row = { id: randomUUID(), created_at: new Date().toISOString(), ...state.payload };
    rows.push(row);
    return { data: { ...row }, error: null };
  }

  const matched = rows.filter((row) =>
    state.filters.every(([column, value]) => row[column] === value),
  );

  if (state.operation === 'update') {
    if (db.failUpdate) {
      return { data: null, error: { message: 'update rejected' } };
    }
    const target = matched[0];
    if (!target) {
      return { data: null, error: { message: 'no rows matched' } };
    }
    Object.assign(target, state.payload);
    return { data: { ...target }, error: null };
  }

  const only = matched[0];
  if (mode === 'single') {
    return only
      ? { data: { ...only }, error: null }
      : { data: null, error: { message: 'no rows' } };
  }
  if (mode === 'maybe') {
    return { data: only ? { ...only } : null, error: null };
  }
  return { data: matched.map((row) => ({ ...row })), error: null };
}

class FakeDb {
  private readonly tables: Record<string, Row[]> = {
    provider_credentials: [],
    merchant_provider_configs: [],
  };
  readonly rpcCalls: { name: string; args: Record<string, unknown> }[] = [];
  failInsert = false;
  failUpdate = false;

  rows(table: string): Row[] {
    const existing = this.tables[table];
    if (existing) {
      return existing;
    }
    const created: Row[] = [];
    this.tables[table] = created;
    return created;
  }

  from(table: string): FakeQuery {
    const state: QueryState = { filters: [], operation: 'select', payload: null };
    const query: FakeQuery = {
      select: () => query,
      insert: (payload) => {
        state.operation = 'insert';
        state.payload = payload;
        return query;
      },
      update: (payload) => {
        state.operation = 'update';
        state.payload = payload;
        return query;
      },
      eq: (column, value) => {
        state.filters.push([column, value]);
        return query;
      },
      order: () => query,
      single: () => execute(this, table, state, 'single'),
      maybeSingle: () => execute(this, table, state, 'maybe'),
      then: (onfulfilled, onrejected) =>
        execute(this, table, state, 'many').then(onfulfilled, onrejected),
    };
    return query;
  }

  rpc(name: string, args?: Record<string, unknown>): Promise<FakeResult> {
    this.rpcCalls.push({ name, args: args ?? {} });
    return Promise.resolve({ data: null, error: null });
  }

  asClient(): SupabaseClient {
    return this as unknown as SupabaseClient;
  }
}

/** A client that fails the test if the service touches it before authorising. */
function forbiddenClient(): SupabaseClient {
  return new Proxy(
    {},
    {
      get() {
        throw new Error('the database was reached before the caller was authorised');
      },
    },
  ) as unknown as SupabaseClient;
}

interface VaultMocks {
  vault: Vault;
  createSecret: Mock;
  readSecret: Mock;
  secretName: Mock;
  rotateSecret: Mock;
  deleteSecret: Mock;
}

/** `readValue` is parameterised so a missing Vault entry can be simulated. */
function makeVault(readValue: string | null = PLAINTEXT): VaultMocks {
  const createSecret = vi.fn(async () => 'vault-created');
  const readSecret = vi.fn(async () => readValue);
  const secretName = vi.fn(async () => `payrata/${MERCHANT_A}/klarna/sandbox/original`);
  const rotateSecret = vi.fn(async () => 'vault-rotated');
  const deleteSecret = vi.fn(async () => true);
  return {
    vault: { createSecret, readSecret, secretName, rotateSecret, deleteSecret },
    createSecret,
    readSecret,
    secretName,
    rotateSecret,
    deleteSecret,
  };
}

function seedCredential(db: FakeDb, overrides: Row = {}): Row {
  const row: Row = {
    id: 'cred-existing',
    merchant_id: MERCHANT_A,
    provider: 'klarna',
    environment: 'sandbox',
    vault_secret_id: 'vault-original',
    key_hint: 'existing hint',
    last_rotated_at: null,
    created_at: '2026-12-10T00:00:00.000Z',
    ...overrides,
  };
  db.rows('provider_credentials').push(row);
  return row;
}

const LOCATOR = { merchantId: MERCHANT_A, provider: 'klarna', environment: 'sandbox' } as const;

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

describe('authorization runs before any I/O', () => {
  it('refuses a caller with no membership in the target merchant', async () => {
    const mocks = makeVault();
    const context = contextFor('owner', MERCHANT_B);

    await expect(
      storeCredential({ client: forbiddenClient(), vault: mocks.vault }, context, {
        ...LOCATOR,
        plaintext: PLAINTEXT,
      }),
    ).rejects.toMatchObject({ code: 'merchant_access_denied', status: 403 });
    expect(mocks.createSecret).not.toHaveBeenCalled();
    expect(mocks.readSecret).not.toHaveBeenCalled();
  });

  it('refuses a cross-merchant read', async () => {
    const mocks = makeVault();
    await expect(
      getCredential(
        { client: forbiddenClient(), vault: mocks.vault },
        contextFor('owner', MERCHANT_B),
        LOCATOR,
      ),
    ).rejects.toMatchObject({ code: 'merchant_access_denied', status: 403 });
    expect(mocks.readSecret).not.toHaveBeenCalled();
  });

  it('refuses a cross-merchant rotation', async () => {
    const mocks = makeVault();
    await expect(
      rotateCredential(
        { client: forbiddenClient(), vault: mocks.vault },
        contextFor('owner', MERCHANT_B),
        { ...LOCATOR, plaintext: PLAINTEXT },
      ),
    ).rejects.toMatchObject({ code: 'merchant_access_denied', status: 403 });
    expect(mocks.rotateSecret).not.toHaveBeenCalled();
  });

  it('refuses a member whose role lacks credentials:manage', async () => {
    const mocks = makeVault();
    await expect(
      storeCredential({ client: forbiddenClient(), vault: mocks.vault }, contextFor('operator'), {
        ...LOCATOR,
        plaintext: PLAINTEXT,
      }),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    expect(mocks.createSecret).not.toHaveBeenCalled();
  });

  it('refuses a finance role for rotation', async () => {
    const mocks = makeVault();
    await expect(
      rotateCredential({ client: forbiddenClient(), vault: mocks.vault }, contextFor('finance'), {
        ...LOCATOR,
        plaintext: PLAINTEXT,
      }),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    expect(mocks.rotateSecret).not.toHaveBeenCalled();
  });

  it('refuses a viewer for a read', async () => {
    const mocks = makeVault();
    await expect(
      getCredential(
        { client: forbiddenClient(), vault: mocks.vault },
        contextFor('viewer'),
        LOCATOR,
      ),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    expect(mocks.readSecret).not.toHaveBeenCalled();
  });

  it('allows an admin, not only an owner', async () => {
    const db = new FakeDb();
    seedCredential(db);
    const mocks = makeVault();

    const loaded = await getCredential(
      { client: db.asClient(), vault: mocks.vault },
      contextFor('admin'),
      LOCATOR,
    );
    expect(loaded?.plaintext).toBe(PLAINTEXT);
  });
});

// ---------------------------------------------------------------------------
// storeCredential
// ---------------------------------------------------------------------------

describe('storeCredential', () => {
  it('encrypts into Vault, records the reference and writes an audit event', async () => {
    const db = new FakeDb();
    const mocks = makeVault();

    const reference = await storeCredential(
      { client: db.asClient(), vault: mocks.vault },
      contextFor('owner'),
      { ...LOCATOR, plaintext: PLAINTEXT, keyHint: 'sandbox key A' },
    );

    expect(mocks.createSecret).toHaveBeenCalledWith(MERCHANT_A, 'klarna', 'sandbox', PLAINTEXT);
    expect(reference.vaultSecretId).toBe('vault-created');
    expect(reference.merchantId).toBe(MERCHANT_A);
    expect(reference.provider).toBe('klarna');
    expect(reference.environment).toBe('sandbox');
    expect(reference.keyHint).toBe('sandbox key A');

    const stored = db.rows('provider_credentials');
    expect(stored).toHaveLength(1);
    expect(stored[0]?.vault_secret_id).toBe('vault-created');

    expect(db.rpcCalls).toContainEqual({
      name: 'log_audit_event',
      args: expect.objectContaining({ p_action: 'provider.credential_stored' }),
    });
  });

  it('never puts the credential value in an audit row or a return value', async () => {
    const db = new FakeDb();
    const mocks = makeVault();

    const reference = await storeCredential(
      { client: db.asClient(), vault: mocks.vault },
      contextFor('owner'),
      { ...LOCATOR, plaintext: PLAINTEXT },
    );

    expect(JSON.stringify(db.rpcCalls)).not.toContain(PLAINTEXT);
    expect(JSON.stringify(reference)).not.toContain(PLAINTEXT);
    expect(JSON.stringify(db.rows('provider_credentials'))).not.toContain(PLAINTEXT);
  });

  it('rejects a second credential for the same triple with 409', async () => {
    const db = new FakeDb();
    seedCredential(db);
    const mocks = makeVault();

    await expect(
      storeCredential({ client: db.asClient(), vault: mocks.vault }, contextFor('owner'), {
        ...LOCATOR,
        plaintext: PLAINTEXT,
      }),
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });

    expect(mocks.createSecret).not.toHaveBeenCalled();
    expect(db.rows('provider_credentials')).toHaveLength(1);
  });

  it('destroys the new secret when the reference row cannot be written', async () => {
    const db = new FakeDb();
    db.failInsert = true;
    const mocks = makeVault();

    await expect(
      storeCredential({ client: db.asClient(), vault: mocks.vault }, contextFor('owner'), {
        ...LOCATOR,
        plaintext: PLAINTEXT,
      }),
    ).rejects.toMatchObject({ code: 'internal_error', status: 500 });

    expect(mocks.deleteSecret).toHaveBeenCalledWith('vault-created');
    expect(db.rows('provider_credentials')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// getCredential
// ---------------------------------------------------------------------------

describe('getCredential', () => {
  it('decrypts the stored secret from Vault', async () => {
    const db = new FakeDb();
    seedCredential(db);
    const mocks = makeVault();

    const loaded = await getCredential(
      { client: db.asClient(), vault: mocks.vault },
      contextFor('owner'),
      LOCATOR,
    );

    expect(mocks.readSecret).toHaveBeenCalledWith('vault-original');
    expect(loaded?.reference.id).toBe('cred-existing');
    expect(loaded?.plaintext).toBe(PLAINTEXT);
  });

  it('returns null when nothing is configured', async () => {
    const db = new FakeDb();
    const mocks = makeVault();

    const loaded = await getCredential(
      { client: db.asClient(), vault: mocks.vault },
      contextFor('owner'),
      LOCATOR,
    );

    expect(loaded).toBeNull();
    expect(mocks.readSecret).not.toHaveBeenCalled();
  });

  it('reports a missing Vault entry as a null value, not as a credential', async () => {
    const db = new FakeDb();
    seedCredential(db);
    const mocks = makeVault(null);

    const loaded = await getCredential(
      { client: db.asClient(), vault: mocks.vault },
      contextFor('owner'),
      LOCATOR,
    );

    expect(loaded?.reference.vaultSecretId).toBe('vault-original');
    expect(loaded?.plaintext).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// rotateCredential
// ---------------------------------------------------------------------------

describe('rotateCredential', () => {
  it('moves the reference to the new secret and then destroys the old one', async () => {
    const db = new FakeDb();
    seedCredential(db);
    const mocks = makeVault();

    const rotated = await rotateCredential(
      { client: db.asClient(), vault: mocks.vault },
      contextFor('owner'),
      { ...LOCATOR, plaintext: PLAINTEXT },
    );

    expect(mocks.rotateSecret).toHaveBeenCalledWith('vault-original', PLAINTEXT);
    expect(rotated.vaultSecretId).toBe('vault-rotated');
    expect(rotated.lastRotatedAt).not.toBeNull();
    // The superseded secret, not the replacement, is what gets destroyed.
    expect(mocks.deleteSecret).toHaveBeenCalledTimes(1);
    expect(mocks.deleteSecret).toHaveBeenCalledWith('vault-original');
    expect(db.rows('provider_credentials')[0]?.vault_secret_id).toBe('vault-rotated');

    expect(db.rpcCalls).toContainEqual({
      name: 'log_audit_event',
      args: expect.objectContaining({
        p_action: 'provider.credential_rotated',
        p_metadata: expect.objectContaining({ previous_vault_secret_id: 'vault-original' }),
      }),
    });
  });

  it('keeps the existing key hint when the caller does not supply one', async () => {
    const db = new FakeDb();
    seedCredential(db);
    const mocks = makeVault();

    const rotated = await rotateCredential(
      { client: db.asClient(), vault: mocks.vault },
      contextFor('owner'),
      { ...LOCATOR, plaintext: PLAINTEXT },
    );

    expect(rotated.keyHint).toBe('existing hint');
  });

  it('replaces the key hint when one is supplied', async () => {
    const db = new FakeDb();
    seedCredential(db);
    const mocks = makeVault();

    const rotated = await rotateCredential(
      { client: db.asClient(), vault: mocks.vault },
      contextFor('owner'),
      { ...LOCATOR, plaintext: PLAINTEXT, keyHint: 'rotated key' },
    );

    expect(rotated.keyHint).toBe('rotated key');
  });

  it('fails with 404 when nothing is configured, without touching Vault', async () => {
    const db = new FakeDb();
    const mocks = makeVault();

    await expect(
      rotateCredential({ client: db.asClient(), vault: mocks.vault }, contextFor('owner'), {
        ...LOCATOR,
        plaintext: PLAINTEXT,
      }),
    ).rejects.toMatchObject({ code: 'not_found', status: 404 });

    expect(mocks.rotateSecret).not.toHaveBeenCalled();
    expect(mocks.deleteSecret).not.toHaveBeenCalled();
  });

  it('destroys the replacement and keeps the old reference when the update fails', async () => {
    const db = new FakeDb();
    seedCredential(db);
    db.failUpdate = true;
    const mocks = makeVault();

    await expect(
      rotateCredential({ client: db.asClient(), vault: mocks.vault }, contextFor('owner'), {
        ...LOCATOR,
        plaintext: PLAINTEXT,
      }),
    ).rejects.toMatchObject({ code: 'internal_error', status: 500 });

    expect(mocks.deleteSecret).toHaveBeenCalledWith('vault-rotated');
    expect(mocks.deleteSecret).not.toHaveBeenCalledWith('vault-original');
    expect(db.rows('provider_credentials')[0]?.vault_secret_id).toBe('vault-original');
  });

  it('never puts the credential value in an audit row', async () => {
    const db = new FakeDb();
    seedCredential(db);
    const mocks = makeVault();

    await rotateCredential({ client: db.asClient(), vault: mocks.vault }, contextFor('owner'), {
      ...LOCATOR,
      plaintext: PLAINTEXT,
    });

    expect(JSON.stringify(db.rpcCalls)).not.toContain(PLAINTEXT);
  });
});
