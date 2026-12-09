/**
 * Server-side authorization guards.
 *
 * Every protected Route Handler resolves the actor context and then calls one of
 * these, so RBAC is enforced on the server per route rather than being a UI
 * convention. They are pure functions over an `ActorContext`, which is what lets
 * the full role x permission matrix be unit-tested without HTTP or a database.
 *
 * These guards answer "may this role perform this capability in this tenant".
 * They do not replace RLS: the database independently refuses the write.
 */
import { hasPermission, type Permission } from '@payrata/security';

import type { ActorContext, MerchantMembership } from './context';
import { forbidden, merchantAccessDenied, noActiveMerchant } from './errors';

/** The active merchant, or a 403 when the caller has none. */
export function requireActiveMerchant(context: ActorContext): MerchantMembership {
  if (!context.activeMerchant) {
    throw noActiveMerchant();
  }
  return context.activeMerchant;
}

/** A specific merchant the caller must currently be an active member of. */
export function requireMerchantAccess(
  context: ActorContext,
  merchantId: string,
): MerchantMembership {
  const membership = context.memberships.find(
    (candidate) => candidate.merchantId === merchantId,
  );
  if (!membership) {
    throw merchantAccessDenied();
  }
  return membership;
}

/** The active merchant, only if its role holds `permission`. */
export function requirePermission(
  context: ActorContext,
  permission: Permission,
): MerchantMembership {
  const membership = requireActiveMerchant(context);
  if (!hasPermission(membership.role, permission)) {
    throw forbidden(`The "${membership.role}" role cannot perform "${permission}".`);
  }
  return membership;
}

/** A specific merchant, only if the caller's role there holds `permission`. */
export function requireMerchantPermission(
  context: ActorContext,
  merchantId: string,
  permission: Permission,
): MerchantMembership {
  const membership = requireMerchantAccess(context, merchantId);
  if (!hasPermission(membership.role, permission)) {
    throw forbidden(`The "${membership.role}" role cannot perform "${permission}".`);
  }
  return membership;
}
