'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';

import { postJson } from '../../../lib/api-client';

/**
 * Sign-in screen.
 *
 * Credentials are posted to the Route Handler, which calls Supabase Auth with
 * the server client and writes the session as httpOnly cookies. No token ever
 * reaches this component.
 */
export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitting(true);
    setError(null);

    const result = await postJson('/api/auth/login', { email, password });
    if (!result.ok) {
      setError(result.error.message);
      setSubmitting(false);
      return;
    }

    // The session cookie was set on that response; refresh so server
    // components re-render with it.
    router.replace('/dashboard');
    router.refresh();
  }

  return (
    <div className="card">
      <h1>Sign in</h1>
      <p className="subtitle">Access your Payrata merchant workspace.</p>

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

        <label className="field">
          <span>Password</span>
          <input
            type="password"
            name="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>

        <button className="button" type="submit" disabled={submitting}>
          {submitting ? 'Signing in…' : 'Sign in'}
        </button>
      </form>

      <div className="footer-links">
        <Link href="/forgot-password">Forgot your password?</Link>
        <Link href="/register">Create an account</Link>
      </div>
    </div>
  );
}
