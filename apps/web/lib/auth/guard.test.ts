import { describe, expect, it } from 'vitest';

import { MERCHANT_ROLES, type MerchantRole, type Permission } from '@payrata/security';

import type { ActorContext, MerchantMembership } from './context';
import { AppError } from './errors';
import {
  requireActiveMerchant,
  requireMerchantAccess,
  requireMerchantPermission,
  requirePermission,
} from './guard';

/**
 * The RBAC enforcement matrix.
 *
 * `packages/security` already proves the *catalog* (role -> permission set)
 * matches the database seed. This suite proves something different and
 * complementary: that the *guards the Route Handlers call* enforce that catalog
 * on the server, for every role, on every protected action — and that a denial
 * is always a 403 `forbidden`, never a silent pass.
 *
 * The expected matrix is transcribed by hand from
 * supabase/migrations/20261209161759_identity_and_tenancy.sql rather than read
 * out of ROLE_PERMISSIONS, so widening a role in code without widening it in the
 * database fails here.
 */

const MERCHANT_A = '11111111-1111-4111-8111-111111111111';
const MERCHANT_B = '22222222-2222-4222-8222-222222222222';
const OTHER_MERCHANT = '33333333-3333-4333-8333-333333333333';
const USER_ID = '44444444-4444-4444-8444-444444444444';

/** A protected action as the API exposes it, and the capability it needs. */
interface ProtectedAction {
  readonly label: string;
  readonly permission: Permission;
}

/**
 * The protected actions Phase 1 exposes, one per catalogued permission. This is
 * the "protected actions" axis of the matrix; the roles are the other axis.
 */
const PROTECTED_ACTIONS: readonly ProtectedAction[] = [
  { label: 'view merchant', permission: 'merchant:read' },
  { label: 'update merchant settings', permission: 'merchant:update' },
  { label: 'view team members', permission: 'membership:read' },
  { label: 'invite or revoke team members', permission: 'membership:manage' },
  { label: 'view provider credentials', permission: 'credentials:read' },
  { label: 'manage provider credentials', permission: 'credentials:manage' },
  { label: 'configure payment providers', permission: 'provider_config:manage' },
  { label: 'view transactions', permission: 'transaction:read' },
  { label: 'create a transaction', permission: 'transaction:create' },
  { label: 'update a transaction', permission: 'transaction:update' },
  { label: 'view refunds', permission: 'refund:read' },
  { label: 'create a refund', permission: 'refund:create' },
  { label: 'manage reconciliation', permission: 'reconciliation:manage' },
  { label: 'read the audit log', permission: 'audit:read' },
];

/** Which of the protected actions each role may perform. Hand-written. */
const EXPECTED_ALLOWED: Record<MerchantRole, readonly Permission[]> = {
  owner: PROTECTED_ACTIONS.map((action) => action.permission),
  admin: PROTECTED_ACTIONS.map((action) => action.permission),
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

function membership(role: MerchantRole, merchantId: string = MERCHANT_A): MerchantMembership {
  return {
    merchantId,
    role,
    track: 'direct_orchestrator',
    legalName: 'Test Merchant Srl',
    tradingName: null,
    joinedAt: '2026-01-01T00:00:00.000Z',
  };
}

function contextWith(
  memberships: readonly MerchantMembership[],
  activeMerchantId: string | null = null,
): ActorContext {
  const active =
    memberships.find((candidate) => candidate.merchantId === activeMerchantId) ??
    memberships[0] ??
    null;
  return {
    userId: USER_ID,
    email: 'member@example.com',
    profile: {
      id: USER_ID,
      email: 'member@example.com',
      fullName: 'Test Member',
      isActive: true,
    },
    isPlatformAdmin: false,
    memberships: [...memberships],
    activeMerchant: active,
  };
}

function contextFor(role: MerchantRole, merchantId: string = MERCHANT_A): ActorContext {
  return contextWith([membership(role, merchantId)]);
}

/** True when the guard lets the call through; rethrows anything unexpected. */
function guardAllows(role: MerchantRole, permission: Permission): boolean {
  try {
    requireMerchantPermission(contextFor(role), MERCHANT_A, permission);
    return true;
  } catch (error) {
    if (error instanceof AppError && error.code === 'forbidden') {
      return false;
    }
    throw error;
  }
}

describe('permission matrix — 5 roles x 14 protected actions', () => {
  it('covers the whole matrix', () => {
    expect(MERCHANT_ROLES).toHaveLength(5);
    expect(PROTECTED_ACTIONS).toHaveLength(14);
    expect(MERCHANT_ROLES.length * PROTECTED_ACTIONS.length).toBe(70);
  });

  const cases = MERCHANT_ROLES.flatMap((role: MerchantRole) =>
    PROTECTED_ACTIONS.map((action) => ({ role, action })),
  );

  it.each(cases)('$role can $action.label: $action.permission', ({ role, action }) => {
    expect(guardAllows(role, action.permission)).toBe(
      EXPECTED_ALLOWED[role].includes(action.permission),
    );
  });
});

describe('denials are explicit 403s', () => {
  it('rejects with AppError forbidden and status 403', () => {
    expect(() => requireMerchantPermission(contextFor('viewer'), MERCHANT_A, 'refund:create'))
      .toThrowError(
        expect.objectContaining({ name: 'AppError', code: 'forbidden', status: 403 }),
      );
  });

  it('names the role and the capability in the message', () => {
    expect(() =>
      requireMerchantPermission(contextFor('operator'), MERCHANT_A, 'membership:manage'),
    ).toThrowError(/"operator" role cannot perform "membership:manage"/);
  });
});

describe('privilege escalation guards', () => {
  it('viewer cannot perform any write capability', () => {
    const writes: readonly Permission[] = [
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
      expect(guardAllows('viewer', permission)).toBe(false);
    }
  });

  it('operator cannot manage members, credentials, providers or audit', () => {
    for (const permission of [
      'membership:manage',
      'credentials:manage',
      'provider_config:manage',
      'audit:read',
    ] as const) {
      expect(guardAllows('operator', permission)).toBe(false);
    }
  });

  it('finance can refund but cannot move money in or manage the team', () => {
    expect(guardAllows('finance', 'refund:create')).toBe(true);
    expect(guardAllows('finance', 'transaction:create')).toBe(false);
    expect(guardAllows('finance', 'membership:manage')).toBe(false);
    expect(guardAllows('finance', 'credentials:manage')).toBe(false);
  });
});

describe('merchant access guards', () => {
  it('requireActiveMerchant rejects a user with no active membership', () => {
    const context = contextWith([]);
    expect(context.activeMerchant).toBeNull();
    expect(() => requireActiveMerchant(context)).toThrowError(
      expect.objectContaining({ code: 'no_active_merchant', status: 403 }),
    );
  });

  it('requireMerchantAccess rejects a merchant the user is not a member of', () => {
    expect(() => requireMerchantAccess(contextFor('owner'), OTHER_MERCHANT)).toThrowError(
      expect.objectContaining({ code: 'merchant_access_denied', status: 403 }),
    );
  });

  it('requireMerchantAccess resolves the membership for a merchant the user is in', () => {
    const resolved = requireMerchantAccess(contextFor('finance'), MERCHANT_A);
    expect(resolved.merchantId).toBe(MERCHANT_A);
    expect(resolved.role).toBe('finance');
  });

  it('requirePermission applies the ACTIVE merchant role', () => {
    const context = contextWith([membership('owner', MERCHANT_A)], MERCHANT_A);
    expect(requirePermission(context, 'membership:manage').merchantId).toBe(MERCHANT_A);
  });
});

describe('per-merchant roles are evaluated independently', () => {
  const context = contextWith(
    [membership('owner', MERCHANT_A), membership('viewer', MERCHANT_B)],
    MERCHANT_A,
  );

  it('owner of A may manage the team in A', () => {
    expect(requireMerchantPermission(context, MERCHANT_A, 'membership:manage').role).toBe('owner');
  });

  it('viewer of B may NOT manage the team in B, despite being owner of A', () => {
    expect(() => requireMerchantPermission(context, MERCHANT_B, 'membership:manage')).toThrowError(
      expect.objectContaining({ code: 'forbidden' }),
    );
  });

  it('viewer of B may still read B', () => {
    expect(requireMerchantPermission(context, MERCHANT_B, 'merchant:read').role).toBe('viewer');
  });
});

describe('platform administrator flag', () => {
  it('does not by itself confer a merchant capability in application code', () => {
    // A platform admin is an explicit allow-list entry used by RLS for
    // cross-tenant reads. App-layer guards answer "what may this role do in THIS
    // merchant", so the flag must not substitute for a merchant role.
    const context: ActorContext = { ...contextFor('viewer'), isPlatformAdmin: true };
    expect(() => requireMerchantPermission(context, MERCHANT_A, 'membership:manage')).toThrowError(
      expect.objectContaining({ code: 'forbidden' }),
    );
  });
});
