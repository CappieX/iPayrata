/**
 * Merchant RBAC catalog.
 *
 * This is the application-side mirror of the database seed that ships in
 * supabase/migrations/20261209161759_identity_and_tenancy.sql
 * (public.roles / public.permissions / public.role_permissions).
 *
 * The database remains the source of truth for *tenant scoping*: RLS decides which
 * rows a caller may touch, using live membership rows. This module is the source of
 * truth for *capability naming* in server code, so a route handler can say
 * `hasPermission(role, 'refund:create')` instead of hard-coding a role list.
 *
 * Kept in lock-step with the seed by permissions.test.ts, which asserts the full
 * 5 roles x 14 permissions matrix.
 */
import { MERCHANT_ROLES, type MerchantRole } from '@payrata/shared';

/** The five merchant-scoped roles, re-exported for consumers. */
export { MERCHANT_ROLES };
export type { MerchantRole };

/** Every capability a merchant member can hold, in the order used by the DB seed. */
export const PERMISSIONS = [
  'merchant:read',
  'merchant:update',
  'membership:read',
  'membership:manage',
  'credentials:read',
  'credentials:manage',
  'provider_config:manage',
  'transaction:read',
  'transaction:create',
  'transaction:update',
  'refund:read',
  'refund:create',
  'reconciliation:manage',
  'audit:read',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

/**
 * Higher rank == more authority. Mirrors public.roles.rank.
 * Use for "does this role dominate that one" questions; use hasPermission for
 * actual capability checks — rank is a convenience, not the permission model.
 */
export const ROLE_RANK: Record<MerchantRole, number> = {
  owner: 50,
  admin: 40,
  finance: 30,
  operator: 20,
  viewer: 10,
};

/**
 * role -> granted permissions. Every permission not listed for a role is denied.
 * Mirrors the role_permissions seed exactly.
 */
export const ROLE_PERMISSIONS: Record<MerchantRole, readonly Permission[]> = {
  // owner / admin are identical in Phase 1.
  owner: [...PERMISSIONS],
  admin: [...PERMISSIONS],
  finance: [
    'merchant:read',
    'membership:read',
    'transaction:read',
    'refund:read',
    'refund:create',
    'reconciliation:manage',
    'audit:read',
  ],
  operator: [
    'merchant:read',
    'transaction:read',
    'transaction:create',
    'transaction:update',
    'refund:read',
  ],
  viewer: ['merchant:read', 'transaction:read', 'refund:read'],
};

/** Narrow an arbitrary string (e.g. a row value) to a MerchantRole. */
export function isMerchantRole(value: unknown): value is MerchantRole {
  return typeof value === 'string' && (MERCHANT_ROLES as readonly string[]).includes(value);
}

/** Narrow an arbitrary string to a Permission key. */
export function isPermission(value: unknown): value is Permission {
  return typeof value === 'string' && (PERMISSIONS as readonly string[]).includes(value);
}

/** The permissions granted to a role (empty for an unknown role). */
export function permissionsForRole(role: MerchantRole): readonly Permission[] {
  return ROLE_PERMISSIONS[role];
}

/** Does `role` hold `permission`? The single capability check used by the app layer. */
export function hasPermission(role: MerchantRole, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

/** Does `role` rank at least as high as `minimum`? */
export function hasAtLeastRole(role: MerchantRole, minimum: MerchantRole): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minimum];
}

/** Permissions held by `role` but not by `other` (used by the team settings screen). */
export function missingPermissions(role: MerchantRole, other: MerchantRole): Permission[] {
  return permissionsForRole(other).filter(
    (permission) => !hasPermission(role, permission),
  );
}
