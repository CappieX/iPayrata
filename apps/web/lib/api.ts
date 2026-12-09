/**
 * The HTTP boundary of the application layer.
 *
 * lib/auth is framework-free and throws `AppError`. This module is the only
 * place that turns one into a response, so the error code -> status mapping the
 * API exposes is defined exactly once.
 */
import { NextResponse } from 'next/server';
import type { ZodType } from 'zod';

import { AppError, internalError, validationError } from './auth/errors';

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
  };
}

/**
 * Runs a Route Handler, converting an `AppError` into its JSON shape. Anything
 * else is logged and reported as an opaque 500 so database or provider text
 * never leaks to the caller.
 */
export async function route(handler: () => Promise<NextResponse>): Promise<NextResponse> {
  try {
    return await handler();
  } catch (error) {
    if (error instanceof AppError) {
      return NextResponse.json(
        { error: { code: error.code, message: error.message } },
        {
          status: error.status,
        },
      );
    }
    console.error('[api] unhandled route error', error);
    const fallback = internalError();
    return NextResponse.json(
      { error: { code: fallback.code, message: fallback.message } },
      { status: fallback.status },
    );
  }
}

/** Parses a JSON request body, mapping malformed JSON to a 400. */
export async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw validationError('Expected a JSON request body.');
  }
}

/** Validates `payload` against `schema`, mapping failures to a 400. */
export function parseWith<T>(schema: ZodType<T>, payload: unknown): T {
  const result = schema.safeParse(payload);
  if (result.success) {
    return result.data;
  }
  const detail = result.error.issues
    .map((issue) =>
      issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message,
    )
    .join('; ');
  throw validationError(detail.length > 0 ? detail : undefined);
}
