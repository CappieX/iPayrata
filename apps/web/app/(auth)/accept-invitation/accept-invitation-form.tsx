'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import { postJson } from '../../../lib/api-client';

interface AcceptResponse {
  membership: { merchant_id?: string } | null;
}

/**
 * Accepts an invitation through the Route Handler.
 *
 * Acceptance requires an authenticated caller whose email matches the invited
 * address — the database enforces both. If the visitor is anonymous the handler
 * answers 401, and this screen sends them to sign in; the token stays in the
 * address bar, so the emailed link remains usable after they do.
 */
export function AcceptInvitationForm({ token }: { token: string }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [needsSignIn, setNeedsSignIn] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  async function handleAccept(): Promise<void> {
    setSubmitting(true);
    setError(null);

    const result = await postJson<AcceptResponse>('/api/invitations/accept', { token });
    if (!result.ok) {
      if (result.error.code === 'unauthenticated') {
        setNeedsSignIn(true);
      } else {
        setError(result.error.message);
      }
      setSubmitting(false);
      return;
    }

    router.replace('/dashboard');
    router.refresh();
  }

  if (needsSignIn) {
    return (
      <div className="card">
        <h1>Sign in to accept</h1>
        <p className="subtitle">
          This invitation is bound to the email address it was sent to. Sign in with that address,
          then open the invitation link again.
        </p>
        <div className="footer-links">
          <Link href="/login">Sign in</Link>
          <Link href="/register">Create an account</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="card">
      <h1>Accept your invitation</h1>
      <p className="subtitle">You have been invited to join a merchant workspace on Payrata.</p>

      {error ? <div className="alert alert-error">{error}</div> : null}

      <button className="button" type="button" onClick={handleAccept} disabled={submitting}>
        {submitting ? 'Accepting…' : 'Accept invitation'}
      </button>

      <div className="footer-links">
        <Link href="/login">Use a different account</Link>
      </div>
    </div>
  );
}
