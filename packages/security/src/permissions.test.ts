import { describe, expect, it } from 'vitest';

import {
  MERCHANT_ROLES,
  PERMISSIONS,
  ROLE_PERMISSIONS,
  ROLE_RANK,
  hasAtLeastRole,
  hasPermission,
  isMerchantRole,
  isPermission,
  missingPermissions,
  permissionsForRole,
  type MerchantRole,
  type Permission,
} from './permissions';

/**
 * The expected permission matrix, transcribed by hand from the SQL seed in
 * supabase/migrations/20261209161759_identity_and_tenancy.sql.
 *
 * It is deliberately NOT derived from ROLE_PERMISSIONS: if someone widens a role in
 * the code without widening it in the database (or vice versa) this test fails.
 */
const EXPECTED: Record<MerchantRole, readonly Permission[]> = {
  owner: [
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
  ],
  admin: [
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
  ],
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

describe('RBAC catalog shape', () => {
  it('defines exactly five merchant roles', () => {
    expect([...MERCHANT_ROLES]).toEqual(['owner', 'admin', 'finance', 'operator', 'viewer']);
  });

  it('defines exactly fourteen permissions', () => {
    expect(PERMISSIONS).toHaveLength(14);
    expect(new Set(PERMISSIONS).size).toBe(14);
  });

  it('grants only permissions that exist in the catalog', () => {
    for (const role of MERCHANT_ROLES) {
      for (const permission of ROLE_PERMISSIONS[role]) {
        expect(PERMISSIONS).toContain(permission);
      }
    }
  });

  it('assigns a positive rank to every role', () => {
    for (const role of MERCHANT_ROLES) {
      expect(ROLE_RANK[role]).toBeGreaterThan(0);
    }
  });
});

describe('permission matrix — role by role (exact set)', () => {
  it.each(MERCHANT_ROLES)('%s holds exactly the permissions from the DB seed', (role) => {
    expect([...permissionsForRole(role)].sort()).toEqual([...EXPECTED[role]].sort());
  });
});

describe('permission matrix — full cross product (5 roles x 14 permissions)', () => {
  const cases = MERCHANT_ROLES.flatMap((role: MerchantRole) =>
    PERMISSIONS.map((permission: Permission) => ({ role, permission })),
  );

  it('covers the whole matrix', () => {
    expect(cases).toHaveLength(70);
  });

  it.each(cases)('$role / $permission', ({ role, permission }) => {
    const expected = EXPECTED[role].includes(permission);
    expect(hasPermission(role, permission)).toBe(expected);
  });
});

describe('role hierarchy', () => {
  it('orders owner > admin > finance > operator > viewer', () => {
    expect([...MERCHANT_ROLES].sort((a, b) => ROLE_RANK[b] - ROLE_RANK[a])).toEqual([
      'owner',
      'admin',
      'finance',
      'operator',
      'viewer',
    ]);
  });

  it('every role ranks at least as high as itself', () => {
    for (const role of MERCHANT_ROLES) {
      expect(hasAtLeastRole(role, role)).toBe(true);
    }
  });

  it('viewer does not rank above operator', () => {
    expect(hasAtLeastRole('viewer', 'operator')).toBe(false);
  });

  it('owner ranks above every other role', () => {
    for (const role of MERCHANT_ROLES) {
      expect(hasAtLeastRole('owner', role)).toBe(true);
    }
  });

  it('nobody ranks above owner', () => {
    for (const role of MERCHANT_ROLES) {
      expect(hasAtLeastRole(role, 'owner')).toBe(role === 'owner');
    }
  });
});

describe('privilege escalation guards', () => {
  it('viewer cannot perform any write capability', () => {
    const writes: Permission[] = [
      'merchant:update',
      'membership:manage',
      'credentials:manage',
      'provider_config:manage',
      'transaction:create',
      'transaction:update',
      'refund:create',
      'reconciliation:manage',
    ];
    for (const permission of writes) {
      expect(hasPermission('viewer', permission)).toBe(false);
    }
  });

  it('operator cannot manage members, credentials or refunds', () => {
    expect(hasPermission('operator', 'membership:manage')).toBe(false);
    expect(hasPermission('operator', 'credentials:manage')).toBe(false);
    expect(hasPermission('operator', 'refund:create')).toBe(false);
    expect(hasPermission('operator', 'audit:read')).toBe(false);
  });

  it('finance can create refunds but cannot manage members or credentials', () => {
    expect(hasPermission('finance', 'refund:create')).toBe(true);
    expect(hasPermission('finance', 'membership:manage')).toBe(false);
    expect(hasPermission('finance', 'credentials:manage')).toBe(false);
    expect(hasPermission('finance', 'transaction:create')).toBe(false);
  });

  it('admin matches owner in Phase 1', () => {
    expect([...permissionsForRole('admin')].sort()).toEqual(
      [...permissionsForRole('owner')].sort(),
    );
  });

  it('missingPermissions(owner, viewer) is empty, and lists viewer gaps for owner', () => {
    expect(missingPermissions('owner', 'viewer')).toEqual([]);
    expect(missingPermissions('viewer', 'owner').sort()).toEqual(
      PERMISSIONS.filter((p) => !EXPECTED.viewer.includes(p)).sort(),
    );
  });
});

describe('type guards', () => {
  it('accepts known roles and rejects anything else', () => {
    expect(isMerchantRole('owner')).toBe(true);
    expect(isMerchantRole('viewer')).toBe(true);
    expect(isMerchantRole('superuser')).toBe(false);
    expect(isMerchantRole(undefined)).toBe(false);
    expect(isMerchantRole(42)).toBe(false);
  });

  it('accepts known permissions and rejects anything else', () => {
    expect(isPermission('refund:create')).toBe(true);
    expect(isPermission('refund:destroy')).toBe(false);
    expect(isPermission(null)).toBe(false);
  });
});
