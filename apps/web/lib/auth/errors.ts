/**
 * Application error model.
 *
 * The data-access layer (lib/auth) is deliberately framework-free: it throws
 * `AppError` rather than returning HTTP responses, so the same authorization
 * code can be unit-tested, integration-tested against a real database, and used
 * from Route Handlers, Server Actions and Server Components alike. Only
 * lib/api.ts translates an `AppError` into a response.
 */

export type AppErrorCode =
  | 'unauthenticated'
  | 'profile_missing'
  | 'profile_inactive'
  | 'no_active_merchant'
  | 'merchant_access_denied'
  | 'forbidden'
  | 'validation_error'
  | 'not_found'
  | 'conflict'
  | 'internal_error';

export class AppError extends Error {
  readonly code: AppErrorCode;
  readonly status: number;

  constructor(code: AppErrorCode, status: number, message: string) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
  }
}

export const unauthenticated = (message = 'Authentication required.'): AppError =>
  new AppError('unauthenticated', 401, message);

export const profileMissing = (message = 'No Payrata profile exists for this account.'): AppError =>
  new AppError('profile_missing', 403, message);

export const profileInactive = (message = 'This account has been deactivated.'): AppError =>
  new AppError('profile_inactive', 403, message);

export const noActiveMerchant = (
  message = 'Select a merchant before performing this operation.',
): AppError => new AppError('no_active_merchant', 403, message);

export const merchantAccessDenied = (
  message = 'You do not have active access to this merchant.',
): AppError => new AppError('merchant_access_denied', 403, message);

export const forbidden = (message = 'You are not allowed to perform this action.'): AppError =>
  new AppError('forbidden', 403, message);

export const validationError = (message = 'The request payload is invalid.'): AppError =>
  new AppError('validation_error', 400, message);

export const notFound = (message = 'The requested resource does not exist.'): AppError =>
  new AppError('not_found', 404, message);

export const conflict = (message = 'The resource is in a conflicting state.'): AppError =>
  new AppError('conflict', 409, message);

export const internalError = (message = 'Unexpected server error.'): AppError =>
  new AppError('internal_error', 500, message);

/**
 * Wraps a Supabase/PostgREST failure as an internal error without leaking raw
 * database text to the caller. The original message is preserved in the cause
 * for logging.
 */
export function fromDatabase(error: { message?: string } | null, context: string): AppError {
  const detail = error?.message ?? 'unknown database error';
  const wrapped = internalError(`${context} failed.`);
  wrapped.cause = detail;
  return wrapped;
}
