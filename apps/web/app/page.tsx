import { SUPPORTED_CURRENCIES } from '@payrata/shared';

export default function HomePage() {
  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', padding: 48 }}>
      <h1>Payrata</h1>
      <p>Multi-tenant payment orchestration platform.</p>
      <p>Supported currencies: {SUPPORTED_CURRENCIES.join(', ')}</p>
    </main>
  );
}
