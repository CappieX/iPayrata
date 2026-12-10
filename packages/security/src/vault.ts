/**
 * Supabase Vault wrapper.
 *
 * Supabase Vault (the `supabase_vault` extension) is where provider credentials
 * are encrypted at rest. The `vault` schema is deliberately NOT reachable through
 * the Data API, so this wrapper talks to the SECURITY DEFINER functions in
 * `public` that 20261210140000_vault_secret_rpc.sql installs:
 *
 *   vault_create_secret(name, plaintext) -> uuid
 *   vault_read_secret(id)                -> text | null
 *   vault_secret_name(id)                -> text | null
 *   vault_delete_secret(id)              -> boolean
 *
 * Key-naming convention
 * ---------------------
 *   payrata/{merchant_id}/{provider_id}/{environment}/{uuid}
 *
 * e.g. payrata/6f1c…/klarna/sandbox/2b0f1e2c-… The convention is not cosmetic:
 * the database-side guard derives the owning merchant from the second path
 * segment and refuses the operation unless the caller is an active owner/admin
 * of it. The components are therefore validated here — a value containing "/"
 * would let a caller forge a different merchant's prefix, so it is rejected
 * before the name is built.
 *
 * Plaintext discipline
 * --------------------
 * The only function that yields plaintext is `readSecret`, and it is called from
 * server-side code only; the result is never serialized into a response. Nothing
 * in this module logs, and no error message embeds a secret value.
 *
 * The wrapper takes a client rather than creating one, so it is a pure function
 * of (client, arguments) and can be unit-tested without a database or a network.
 */
import { randomUUID } from 'node:crypto';

import type { Environment } from '@payrata/shared';

/** First path segment of every Payrata-managed secret name. */
export const VAULT_SECRET_PREFIX = 'payrata';

/** A failure surfaced by Vault. Never carries secret material. */
export class VaultError extends Error {
  readonly operation: string;

  constructor(operation: string, message: string) {
    super(message);
    this.name = 'VaultError';
    this.operation = operation;
  }
}

/** The response shape supabase-js returns from `.rpc()`. */
export interface VaultRpcResult {
  data: unknown;
  error: { message?: string } | null;
}

/**
 * The slice of a Supabase client this wrapper needs. Structurally satisfied by
 * `SupabaseClient`, but stated here so the package does not depend on
 * `@supabase/supabase-js` and so tests can pass a trivial fake.
 */
export interface VaultRpcClient {
  rpc(name: string, args?: Record<string, unknown>): PromiseLike<VaultRpcResult>;
}

export interface Vault {
  /** Encrypts `plaintext` and returns the new secret's id. */
  createSecret(
    merchantId: string,
    providerId: string,
    environment: Environment,
    plaintext: string,
  ): Promise<string>;
  /** Decrypts a secret, or returns null when it no longer exists. */
  readSecret(vaultSecretId: string): Promise<string | null>;
  /** Name of a secret (never its value), or null when it no longer exists. */
  secretName(vaultSecretId: string): Promise<string | null>;
  /**
   * Creates a replacement secret under the same name stem and returns its id.
   *
   * Rotation is a three-step operation and this is only the first: the caller
   * must move its stored reference to the new id and only then call
   * `deleteSecret(oldVaultSecretId)`. Deleting here would leave a caller that
   * keeps an external reference pointing at a secret that no longer exists.
   */
  rotateSecret(oldVaultSecretId: string, newPlaintext: string): Promise<string>;
  /** Deletes a secret. Idempotent: false when there was nothing to delete. */
  deleteSecret(vaultSecretId: string): Promise<boolean>;
}

/** Rejects a value that would corrupt the name's path structure. */
function assertNameComponent(component: string, label: string): void {
  if (component.length === 0 || component.includes('/')) {
    throw new VaultError('buildSecretName', `Invalid ${label} in a vault secret name.`);
  }
}

/** Builds `payrata/{merchant}/{provider}/{environment}/{uuid}`. */
export function buildSecretName(
  merchantId: string,
  providerId: string,
  environment: Environment,
  uuid: string = randomUUID(),
): string {
  assertNameComponent(merchantId, 'merchant id');
  assertNameComponent(providerId, 'provider');
  assertNameComponent(environment, 'environment');
  assertNameComponent(uuid, 'uuid');
  return [VAULT_SECRET_PREFIX, merchantId, providerId, environment, uuid].join('/');
}

/** `payrata/{merchant}/{provider}/{environment}` — the name minus its uuid. */
function nameStem(name: string): string {
  const separator = name.lastIndexOf('/');
  if (separator <= 0) {
    throw new VaultError('rotateSecret', 'The stored secret name is not recognisable.');
  }
  return name.slice(0, separator);
}

export function createVault(client: VaultRpcClient): Vault {
  async function call(
    operation: string,
    fn: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const { data, error } = await client.rpc(fn, args);
    if (error) {
      // Only the database's own message is surfaced; it never contains a value.
      throw new VaultError(
        operation,
        `Vault ${operation} failed: ${error.message ?? 'unknown error'}.`,
      );
    }
    return data;
  }

  async function secretName(vaultSecretId: string): Promise<string | null> {
    const name = await call('secretName', 'vault_secret_name', { p_secret_id: vaultSecretId });
    return typeof name === 'string' && name.length > 0 ? name : null;
  }

  async function createSecret(
    merchantId: string,
    providerId: string,
    environment: Environment,
    plaintext: string,
  ): Promise<string> {
    if (typeof plaintext !== 'string' || plaintext.length === 0) {
      throw new VaultError('createSecret', 'A non-empty secret value is required.');
    }
    const name = buildSecretName(merchantId, providerId, environment);
    const id = await call('createSecret', 'vault_create_secret', {
      p_name: name,
      p_plaintext: plaintext,
    });
    if (typeof id !== 'string' || id.length === 0) {
      throw new VaultError('createSecret', 'Vault did not return a secret id.');
    }
    return id;
  }

  async function readSecret(vaultSecretId: string): Promise<string | null> {
    const value = await call('readSecret', 'vault_read_secret', { p_secret_id: vaultSecretId });
    return typeof value === 'string' ? value : null;
  }

  async function rotateSecret(oldVaultSecretId: string, newPlaintext: string): Promise<string> {
    if (typeof newPlaintext !== 'string' || newPlaintext.length === 0) {
      throw new VaultError('rotateSecret', 'A non-empty secret value is required.');
    }
    const oldName = await secretName(oldVaultSecretId);
    if (oldName === null) {
      throw new VaultError('rotateSecret', 'The secret being rotated no longer exists.');
    }
    const name = `${nameStem(oldName)}/${randomUUID()}`;
    const id = await call('createSecret', 'vault_create_secret', {
      p_name: name,
      p_plaintext: newPlaintext,
    });
    if (typeof id !== 'string' || id.length === 0) {
      throw new VaultError('rotateSecret', 'Vault did not return a secret id.');
    }
    return id;
  }

  async function deleteSecret(vaultSecretId: string): Promise<boolean> {
    const deleted = await call('deleteSecret', 'vault_delete_secret', {
      p_secret_id: vaultSecretId,
    });
    return deleted === true;
  }

  return { createSecret, readSecret, secretName, rotateSecret, deleteSecret };
}
