/**
 * Request payload schemas.
 *
 * Validation happens at the HTTP boundary only — the layer below trusts its
 * inputs, because everything that reaches it has either passed through here or
 * came from the database.
 */
import { z } from 'zod';

import { MERCHANT_ROLES } from '@payrata/shared';

import { MAX_CREDENTIAL_LENGTH, MIN_CREDENTIAL_LENGTH } from '../providers/connection-test';

/** Bounded and format-checked; the value is trimmed before it is ever compared. */
export const emailSchema = z.string().trim().min(3).max(320).pipe(z.email());

export const passwordSchema = z.string().min(8).max(200);

export const signupSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  fullName: z.string().trim().min(1).max(200).optional(),
});

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(200),
});

export const forgotPasswordSchema = z.object({
  email: emailSchema,
});

export const switchMerchantSchema = z.object({
  merchantId: z.uuid(),
});

export const createInvitationSchema = z.object({
  email: emailSchema,
  role: z.enum(MERCHANT_ROLES).default('viewer'),
});

export const acceptInvitationSchema = z.object({
  token: z.string().min(16).max(200),
});

/**
 * Body of a provider credential write (PUT /api/providers/:id/credentials).
 *
 * `plaintext` is deliberately not trimmed, transformed or refined in any other
 * way: it is secret material, and a credential that a provider issues with
 * leading or trailing characters must be stored exactly as given. The length
 * bounds are shared with the connection test so a value that can be stored can
 * also be tested.
 */
export const providerCredentialSchema = z.object({
  plaintext: z.string().min(MIN_CREDENTIAL_LENGTH).max(MAX_CREDENTIAL_LENGTH),
  keyHint: z.string().trim().min(1).max(100).nullish(),
});

export type SignupInput = z.infer<typeof signupSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type ForgotPasswordInput = z.infer<typeof forgotPasswordSchema>;
export type SwitchMerchantInput = z.infer<typeof switchMerchantSchema>;
export type CreateInvitationInput = z.infer<typeof createInvitationSchema>;
export type AcceptInvitationInput = z.infer<typeof acceptInvitationSchema>;
export type ProviderCredentialInput = z.infer<typeof providerCredentialSchema>;
