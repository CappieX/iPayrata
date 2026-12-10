'use client';

import { useState } from 'react';

import { postJson } from '../../../../lib/api-client';

interface ConnectionTestResponse {
  ok: boolean;
  latency_ms: number;
  reason: string | null;
  error: string | null;
  note: string;
}

/**
 * Runs the connection test for one provider configuration.
 *
 * Both providers are exercised with a live sandbox call (see the route and
 * lib/providers/connection-test.ts): the verdict comes from the adapter's ping,
 * and the `note` states which call was made, so the disclosure is always
 * accurate. The response never contains a credential: the secret is decrypted
 * inside the Route Handler and stays there.
 */
export function TestConnectionButton({
  configurationId,
  provider,
}: {
  configurationId: string;
  provider: string;
}) {
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<ConnectionTestResponse | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  async function run(): Promise<void> {
    setPending(true);
    setResult(null);
    setFailure(null);

    const response = await postJson<ConnectionTestResponse>(
      `/api/providers/${configurationId}/test`,
      {},
    );

    if (response.ok) {
      setResult(response.data);
    } else {
      setFailure(response.error.message);
    }
    setPending(false);
  }

  return (
    <div className="stack">
      <button
        className="button button-secondary"
        type="button"
        disabled={pending}
        onClick={() => void run()}
      >
        {pending ? 'Testing…' : 'Test connection'}
      </button>

      {failure ? <div className="alert alert-error">{failure}</div> : null}

      {result ? (
        <div className={result.ok ? 'alert alert-success' : 'alert alert-error'}>
          <strong>
            {result.ok ? 'Credential accepted' : 'Credential rejected'} ({provider})
          </strong>
          <div>
            {result.ok
              ? provider === 'klarna'
                ? 'Klarna accepted the stored credential.'
                : provider === 'scalapay'
                  ? 'Scalapay accepted the stored credential.'
                  : 'The stored credential is present and well-formed.'
              : result.error}
          </div>
          <div className="muted">{result.note}</div>
        </div>
      ) : null}
    </div>
  );
}
