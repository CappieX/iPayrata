'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';

import { postJson } from '../../../lib/api-client';

interface SignupResponse {
  user: { id: string; email: string | null } | null;
  requiresEmailConfirmation: boolean;
}

/**
 * Registration screen.
 *
 * The account is created by /api/auth/signup. The `public.users` profile row is
 * not written here — it is projected from `auth.users` by a database trigger, so
 * a credential can never exist without a profile.
 */
export default function RegisterPage() {
  const router = useRouter();
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [confirmationSent, setConfirmationSent] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitting(true);
    setError(null);

    const name = fullName.trim();
    const result = await postJson<SignupResponse>('/api/auth/signup', {
      email,
      password,
      ...(name.length > 0 ? { fullName: name } : {}),
    });

    if (!result.ok) {
      setError(result.error.message);
      setSubmitting(false);
      return;
    }

    if (result.data.requiresEmailConfirmation) {
      setConfirmationSent(true);
      setSubmitting(false);
      return;
    }

    router.replace('/dashboard');
    router.refresh();
  }

  if (confirmationSent) {
    return (
      <div className="card">
        <h1>Confirm your email</h1>
        <div className="alert alert-success">
          We sent a confirmation link to <strong>{email}</strong>.
        </div>
        <p className="muted">
          Open that link to activate the account, then sign in. An account with no merchant
          membership yet will be able to sign in but will not see any merchant data.
        </p>
        <div className="footer-links">
          <Link href="/login">Back to sign in</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="card">
      <h1>Create your account</h1>
      <p className="subtitle">Payrata access is granted by invitation or by an administrator.</p>

      {error ? <div className="alert alert-error">{error}</div> : null}

      <form onSubmit={handleSubmit} noValidate>
        <label className="field">
          <span>Full name</span>
          <input
            type="text"
            name="fullName"
            autoComplete="name"
            maxLength={200}
            value={fullName}
            onChange={(event) => setFullName(event.target.value)}
          />
        </label>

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
            autoComplete="new-password"
            required
            minLength={8}
            maxLength={200}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>

        <button className="button" type="submit" disabled={submitting}>
          {submitting ? 'Creating account…' : 'Create account'}
        </button>
      </form>

      <div className="footer-links">
        <Link href="/login">Already have an account?</Link>
      </div>
    </div>
  );
}
