/**
 * Client-side wrapper around the Route Handlers.
 *
 * Every auth mutation goes through the server so tokens stay in httpOnly
 * cookies. This helper only normalizes the `{ error: { code, message } }` body
 * that lib/api.ts produces, so a form can render `error.message` directly.
 */

export interface ApiFailure {
  code: string;
  message: string;
}

export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: ApiFailure };

const UNREACHABLE: ApiFailure = {
  code: 'internal_error',
  message: 'Could not reach the server. Please try again.',
};

function isApiFailure(value: unknown): value is ApiFailure {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { message?: unknown }).message === 'string'
  );
}

export async function postJson<T>(url: string, body: unknown = {}): Promise<ApiResult<T>> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    return { ok: false, error: UNREACHABLE };
  }

  const payload: unknown = await response.json().catch(() => null);

  if (!response.ok) {
    const failure = (payload as { error?: unknown } | null)?.error;
    return { ok: false, error: isApiFailure(failure) ? failure : UNREACHABLE };
  }

  return { ok: true, data: payload as T };
}
