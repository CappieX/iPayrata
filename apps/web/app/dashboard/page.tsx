import Link from 'next/link';
import { redirect } from 'next/navigation';

import type { MerchantTrack } from '@payrata/shared';

import type { ActorContext } from '../../lib/auth/context';
import { AppError } from '../../lib/auth/errors';
import { loadActorContext } from '../../lib/auth/server';

import { DashboardControls } from './controls';

const TRACK_LABELS: Record<MerchantTrack, string> = {
  direct_orchestrator: 'Direct orchestrator (Track 1)',
  merchant_of_record: 'Merchant of record (Track 2)',
};

/**
 * Minimal authenticated landing page.
 *
 * It exists so the auth screens have somewhere to land and so the resolved
 * tenant context is visible: who you are, which merchant you are acting in, your
 * role there, and which merchant model that tenant runs under. The full product
 * dashboard is M12.
 */
export default async function DashboardPage() {
  let context: ActorContext | null = null;
  let failure: AppError | null = null;

  try {
    context = await loadActorContext();
  } catch (error) {
    if (error instanceof AppError) {
      failure = error;
    } else {
      throw error;
    }
  }

  if (!context) {
    // No valid session: send them to sign in.
    if (!failure || failure.status === 401) {
      redirect('/login');
    }
    return (
      <main className="page">
        <div className="card">
          <h1>Account unavailable</h1>
          <div className="alert alert-error">{failure.message}</div>
          <div className="footer-links">
            <Link href="/login">Back to sign in</Link>
          </div>
        </div>
      </main>
    );
  }

  const active = context.activeMerchant;
  const options = context.memberships.map((membership) => ({
    merchantId: membership.merchantId,
    label: membership.tradingName ?? membership.legalName,
    role: membership.role,
  }));

  return (
    <main className="page-wide stack">
      <div className="card">
        <h1>Payrata workspace</h1>
        <p className="subtitle">Signed in as {context.email ?? context.profile.email}.</p>
        <dl className="meta">
          <dt>Email</dt>
          <dd>{context.profile.email}</dd>
          <dt>Name</dt>
          <dd>{context.profile.fullName ?? '—'}</dd>
          <dt>Platform admin</dt>
          <dd>{context.isPlatformAdmin ? 'Yes' : 'No'}</dd>
        </dl>
      </div>

      {active ? (
        <div className="card">
          <h2>Active merchant</h2>
          <dl className="meta">
            <dt>Trading name</dt>
            <dd>{active.tradingName ?? active.legalName}</dd>
            <dt>Legal name</dt>
            <dd>{active.legalName}</dd>
            <dt>Merchant model</dt>
            <dd>
              <span className="tag">{TRACK_LABELS[active.track]}</span>
            </dd>
            <dt>Your role</dt>
            <dd>
              <span className="tag">{active.role}</span>
            </dd>
          </dl>
        </div>
      ) : (
        <div className="card">
          <h2>No merchant access yet</h2>
          <p className="muted">
            Your account has no active merchant membership. Access is granted by invitation or by an
            administrator.
          </p>
        </div>
      )}

      <DashboardControls options={options} activeMerchantId={active?.merchantId ?? ''} />

      <p className="muted">
        This is the authentication landing page. The full merchant dashboard is delivered in M12.
      </p>
    </main>
  );
}
