'use client';

import Link from 'next/link';
import { useState, type FormEvent } from 'react';

import { createSupabaseBrowserClient } from '../../../lib/supabase/client';

/**
 * Completes the password reset started from /forgot-password.
 *
 * This is the one place a browser Supabase client is used, and it is not an
 * authentication boundary: the recovery link has already established a session
 * (the reset email redirects here), and this call only updates the credential on
 * that existing session. Authorization for everything else stays server-side.
 */
export default function ResetPasswordPage() {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitting(true);
    setError(null);

    const supabase = createSupabaseBrowserClient();
    const { error: updateError } = await supabase.auth.updateUser({ password });

    if (updateError) {
      setError(updateError.message);
      setSubmitting(false);
      return;
    }

    setDone(true);
    setSubmitting(false);
  }

  if (done) {
    return (
      <div className="card">
        <h1>Password updated</h1>
        <div className="alert alert-success">Your new password is active.</div>
        <div className="footer-links">
          <Link href="/dashboard">Go to your workspace</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="card">
      <h1>Choose a new password</h1>
      <p className="subtitle">Open this page from the reset link in your email.</p>

      {error ? <div className="alert alert-error">{error}</div> : null}

      <form onSubmit={handleSubmit} noValidate>
        <label className="field">
          <span>New password</span>
          <input
            type="password"
            name="password"
            autoComplete="new-password"
            required
            minLength={8}
            maxLength={200}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>

        <button className="button" type="submit" disabled={submitting}>
          {submitting ? 'Saving…' : 'Set new password'}
        </button>
      </form>
    </div>
  );
}
