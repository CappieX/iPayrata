/**
 * Invitation token handling.
 *
 * Only the SHA-256 hash of a token is stored in `public.invitations.token`; the
 * raw token is returned to the caller exactly once (stand-in for the e-mail we
 * will send in a later milestone). Accepting an invitation hashes the presented
 * token and matches it against the stored hash, so read access to the
 * invitations table cannot be replayed into a usable link.
 *
 * The hash must match the SQL side byte for byte: accept_invitation() compares
 * `encode(extensions.digest(token, 'sha256'), 'hex')`, i.e. lowercase hex of the
 * UTF-8 token. Hence `digest('hex')` over `update(token, 'utf8')`.
 */
import { createHash, randomBytes } from 'node:crypto';

/** How long an invitation stays acceptable. */
export const INVITATION_TTL_DAYS = 7;

const TOKEN_BYTES = 32;

/** Hex SHA-256 of the raw token. */
export function hashInvitationToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** A fresh single-use token plus the hash to persist. */
export function generateInvitationToken(): { token: string; tokenHash: string } {
  const token = randomBytes(TOKEN_BYTES).toString('base64url');
  return { token, tokenHash: hashInvitationToken(token) };
}

/** Absolute expiry timestamp for a newly created invitation. */
export function invitationExpiresAt(now: Date = new Date()): string {
  return new Date(now.getTime() + INVITATION_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString();
}
