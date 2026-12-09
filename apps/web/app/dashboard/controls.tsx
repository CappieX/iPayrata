'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';

import { postJson } from '../../lib/api-client';

export interface SwitchOption {
  merchantId: string;
  label: string;
  role: string;
}

/**
 * Session controls: switch the active merchant, and sign out.
 *
 * Switching posts to /api/auth/merchant, which re-validates the membership
 * server-side before storing the preference. The subsequent `router.refresh()`
 * re-renders the server component, so the new scope is visible immediately —
 * there is no client-side copy of the tenant.
 */
export function DashboardControls({
  options,
  activeMerchantId,
}: {
  options: SwitchOption[];
  activeMerchantId: string;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function switchMerchant(merchantId: string): Promise<void> {
    if (merchantId === activeMerchantId) {
      return;
    }
    setPending(true);
    setError(null);

    const result = await postJson('/api/auth/merchant', { merchantId });
    if (!result.ok) {
      setError(result.error.message);
      setPending(false);
      return;
    }

    router.refresh();
    setPending(false);
  }

  async function signOut(): Promise<void> {
    setPending(true);
    await postJson('/api/auth/logout');
    router.replace('/login');
    router.refresh();
  }

  return (
    <div className="card">
      <h2>Session</h2>

      {error ? <div className="alert alert-error">{error}</div> : null}

      {options.length > 1 ? (
        <label className="field">
          <span>Active merchant</span>
          <select
            value={activeMerchantId}
            disabled={pending}
            onChange={(event) => void switchMerchant(event.target.value)}
          >
            {options.map((option) => (
              <option key={option.merchantId} value={option.merchantId}>
                {option.label} — {option.role}
              </option>
            ))}
          </select>
        </label>
      ) : null}

      <button
        className="button button-secondary"
        type="button"
        disabled={pending}
        onClick={() => void signOut()}
      >
        Sign out
      </button>
    </div>
  );
}
