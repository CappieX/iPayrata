import Link from 'next/link';
import { redirect } from 'next/navigation';

import { ENVIRONMENTS, type Environment } from '@payrata/shared';

import { AppError } from '../../../../lib/auth/errors';
import type { ActorContext } from '../../../../lib/auth/context';
import { loadActorContext } from '../../../../lib/auth/server';
import { listProviderStatuses, type ProviderStatus } from '../../../../lib/providers/credentials';
import { createSupabaseServerClient } from '../../../../lib/supabase/server';

import { TestConnectionButton } from './test-connection-button';

const ENVIRONMENT_LABELS: Record<Environment, string> = {
  sandbox: 'Sandbox',
  production: 'Production',
};

type SearchParams = Record<string, string | string[] | undefined>;

function readEnvironmentFilter(params: SearchParams): Environment | null {
  const raw = params.environment;
  const value = Array.isArray(raw) ? raw[0] : raw;
  return (ENVIRONMENTS as readonly string[]).includes(value ?? '') ? (value as Environment) : null;
}

function filterHref(environment: Environment | null): string {
  return environment ? `/settings/providers?environment=${environment}` : '/settings/providers';
}

function CredentialSummary({ status }: { status: ProviderStatus }) {
  if (!status.credential) {
    return <span className="tag">No credential</span>;
  }
  return (
    <span className="tag">
      {status.credential.keyHint ? `Credential: ${status.credential.keyHint}` : 'Credential stored'}
    </span>
  );
}

/**
 * Read-only provider settings.
 *
 * Scope is deliberately narrow for M5: it reports which providers are configured
 * for the active merchant, in which environment, whether a credential is
 * installed for each, and it offers the connection test. There is **no
 * credential input form** — secret entry arrives in a later milestone, and until
 * then credentials are installed through the API only.
 *
 * Configuration rows are readable by every member of the merchant (RLS:
 * `merchant_provider_configs_select`), but credential metadata is only visible
 * to owner/admin (RLS on `provider_credentials`). For other roles a credential
 * therefore reads as "no credential" rather than as an error — noted in the UI
 * so the smaller picture is not mistaken for missing data.
 */
export default async function ProviderSettingsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const environment = readEnvironmentFilter(await searchParams);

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
  let statuses: ProviderStatus[] = [];
  let listFailure: string | null = null;

  if (active) {
    try {
      statuses = await listProviderStatuses(
        await createSupabaseServerClient(),
        active.merchantId,
        environment ?? undefined,
      );
    } catch (error) {
      if (error instanceof AppError) {
        listFailure = error.message;
      } else {
        throw error;
      }
    }
  }

  const canManageCredentials =
    active !== null && (active.role === 'owner' || active.role === 'admin');

  return (
    <main className="page-wide stack">
      <div className="card">
        <h1>Providers</h1>
        <p className="subtitle">
          {active
            ? `Configured payment providers for ${active.tradingName ?? active.legalName}.`
            : 'Provider settings'}
        </p>

        {active ? (
          <div className="footer-links">
            <Link href={filterHref(null)}>All environments</Link>
            <Link href={filterHref('sandbox')}>Sandbox</Link>
            <Link href={filterHref('production')}>Production</Link>
          </div>
        ) : null}
      </div>

      {!active ? (
        <div className="card">
          <h2>No merchant access yet</h2>
          <p className="muted">
            Your account has no active merchant membership, so there is nothing to show here.
          </p>
        </div>
      ) : listFailure ? (
        <div className="card">
          <div className="alert alert-error">{listFailure}</div>
        </div>
      ) : statuses.length === 0 ? (
        <div className="card">
          <h2>No providers configured</h2>
          <p className="muted">
            {environment
              ? `No provider is configured for ${ENVIRONMENT_LABELS[environment].toLowerCase()}.`
              : 'No payment provider has been enabled for this merchant yet.'}
          </p>
        </div>
      ) : (
        statuses.map((status) => (
          <div className="card" key={status.id}>
            <h2>
              {status.provider}{' '}
              <span className="tag">{ENVIRONMENT_LABELS[status.environment]}</span>
            </h2>
            <dl className="meta">
              <dt>Status</dt>
              <dd>{status.isEnabled ? 'Enabled' : 'Disabled'}</dd>
              <dt>Priority</dt>
              <dd>{status.priority}</dd>
              <dt>Credential</dt>
              <dd>
                <CredentialSummary status={status} />
              </dd>
              <dt>Last rotated</dt>
              <dd>{status.credential?.lastRotatedAt ?? '—'}</dd>
            </dl>

            <div className="stack">
              <TestConnectionButton configurationId={status.id} provider={status.provider} />
            </div>
          </div>
        ))
      )}

      <p className="muted">
        {canManageCredentials
          ? 'A passing test currently only means the stored credential is present and well-formed; no request is made to the provider yet.'
          : 'Credential details are visible to owners and admins only. A passing test only means the stored credential is present and well-formed; no request is made to the provider yet.'}
      </p>
    </main>
  );
}
