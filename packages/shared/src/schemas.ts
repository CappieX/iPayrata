import { z } from 'zod';

import { SUPPORTED_CURRENCIES } from './constants';
import { PAYMENT_PROVIDERS, TRANSACTION_STATUSES } from './enums';

/**
 * Server-side validation schemas for inbound/outbound domain payloads.
 * These MUST be applied on the server; browser-supplied values are never trusted.
 */

export const moneySchema = z.object({
  amountMinor: z.number().int().nonnegative(),
  currency: z.enum(SUPPORTED_CURRENCIES),
});

/**
 * Redirect URLs must be plain http(s). This blocks `javascript:`, `data:` and other
 * schemes that are valid URLs but unsafe as a checkout return target.
 */
export const httpUrlSchema = z
  .string()
  .url()
  .refine((value) => /^https?:\/\//i.test(value), {
    message: 'URL must use the http or https scheme',
  });

export const createPaymentRequestSchema = z.object({
  merchantId: z.string().uuid(),
  amount: moneySchema,
  reference: z.string().min(1).max(140),
  description: z.string().max(255).optional(),
  returnUrl: httpUrlSchema,
  idempotencyKey: z.string().min(8).max(128),
});

export const refundRequestSchema = z.object({
  providerReference: z.string().min(1).max(190),
  amount: moneySchema,
  idempotencyKey: z.string().min(8).max(128),
  reason: z.string().max(255).optional(),
});

export const parsedWebhookEventSchema = z.object({
  provider: z.enum(PAYMENT_PROVIDERS),
  eventId: z.string().min(1).max(190),
  eventType: z.string().min(1).max(190),
  providerReference: z.string().min(1).max(190).optional(),
  status: z.enum(TRANSACTION_STATUSES).optional(),
  amount: moneySchema.optional(),
  receivedAt: z.string(),
  raw: z.unknown(),
});

export type MoneyInput = z.infer<typeof moneySchema>;
export type CreatePaymentRequestInput = z.infer<typeof createPaymentRequestSchema>;
export type RefundRequestInput = z.infer<typeof refundRequestSchema>;
export type ParsedWebhookEventInput = z.infer<typeof parsedWebhookEventSchema>;
