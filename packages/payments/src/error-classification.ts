import type { ErrorCategory, NormalizedProviderError } from '@payrata/shared';

/**
 * Default retryability per normalized error category.
 * A provider may override this via `NormalizedProviderError.retryable`, because
 * provider-specific classifications take precedence over generic assumptions.
 */
export const ERROR_CATEGORY_RETRYABILITY: Record<ErrorCategory, boolean> = {
  // Soft / retryable
  provider_outage: true,
  provider_unavailable: true,
  retryable_technical: true,
  // Hard / non-retryable
  fraud_rejection: false,
  invalid_payment_information: false,
  customer_cancelled: false,
  unsupported_payment_method: false,
  authentication_failed: false,
  provider_rejected: false,
  // Unknown outcome must never be treated as a failure or auto-retried
  unknown: false,
};

/** Whether the error may be retried (typically on a fallback provider). */
export function isRetryable(error: NormalizedProviderError): boolean {
  if (typeof error.retryable === 'boolean') {
    return error.retryable;
  }
  return ERROR_CATEGORY_RETRYABILITY[error.category];
}

/** Whether the error conclusively establishes that the attempt did not succeed. */
export function isConclusiveFailure(error: NormalizedProviderError): boolean {
  return error.category !== 'unknown';
}

/**
 * Whether a failed attempt may fall back to the next provider.
 * Only a *conclusive* and *retryable* failure qualifies; unknown outcomes are
 * held for reconciliation instead of triggering a second charge.
 */
export function canFallbackToNextProvider(error: NormalizedProviderError): boolean {
  return isConclusiveFailure(error) && isRetryable(error);
}
