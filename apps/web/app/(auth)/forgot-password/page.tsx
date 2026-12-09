'use client';

import Link from 'next/link';
import { useState, type FormEvent } from 'react';

import { postJson } from '../../../lib/api-client';

/**
 * Forgot-password screen.
 *
 * The Route Handler always answers 202 with the same body, so this screen cannot
 * be used to discover whether an address is registered. The confirmation text is
 * deliberately conditional in its wording ("if that address has an account").
 */
export default function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitting(true);
    setError(null);

    const result = await postJson('/api/auth/password/forgot', { email });
    if (!result.ok && result.error.code === 'validation_error') {
      setError(result.error.message);
      setSubmitting(false);
      return;
    }

    // Any other outcome is indistinguishable from success on purpose.
    setSubmitted(true);
    setSubmitting(false);
  }

  if (submitted) {
    return (
      <div className="card">
        <h1>Check your email</h1>
        <div className="alert alert-success">
          If that address has a Payrata account, a password reset link is on its way.
        </div>
        <div className="footer-links">
          <Link href="/login">Back to sign in</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="card">
      <h1>Reset your password</h1>
      <p className="subtitle">We will email you a link to choose a new one.</p>

      {error ? <div className="alert alert-error">{error}</div> : null}

      <form onSubmit={handleSubmit} noValidate>
        <label className="field">
          <span>Email</span>
          <input
            type="email"
            name="email"
            autoComplete="email"
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </label>

        <button className="button" type="submit" disabled={submitting}>
          {submitting ? 'Sending…' : 'Send reset link'}
        </button>
      </form>

      <div className="footer-links">
        <Link href="/login">Back to sign in</Link>
      </div>
    </div>
  );
}
