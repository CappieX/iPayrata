import Link from 'next/link';

import { AcceptInvitationForm } from './accept-invitation-form';

/**
 * Invitation acceptance screen.
 *
 * The invitation token arrives in the query string (the emailed link points
 * here). The page only extracts it; the decision to grant a membership is made
 * entirely by the `accept_invitation` database routine behind
 * /api/invitations/accept, so nothing here can widen access.
 */
export default async function AcceptInvitationPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string | string[] }>;
}) {
  const params = await searchParams;
  const raw = params.token;
  const token = Array.isArray(raw) ? raw[0] : raw;

  if (!token) {
    return (
      <div className="card">
        <h1>Invitation link required</h1>
        <p className="subtitle">Open this page from the invitation link in your email.</p>
        <div className="footer-links">
          <Link href="/login">Back to sign in</Link>
        </div>
      </div>
    );
  }

  return <AcceptInvitationForm token={token} />;
}
