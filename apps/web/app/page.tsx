import Link from 'next/link';

import { SUPPORTED_CURRENCIES } from '@payrata/shared';

export default function HomePage() {
  return (
    <main className="page">
      <div className="card">
        <h1>Payrata</h1>
        <p className="subtitle">Multi-tenant payment orchestration platform.</p>
        <p className="muted">Supported currencies: {SUPPORTED_CURRENCIES.join(', ')}</p>
        <div className="footer-links">
          <Link href="/login">Sign in</Link>
          <Link href="/register">Create an account</Link>
          <Link href="/dashboard">Your workspace</Link>
        </div>
      </div>
    </main>
  );
}
