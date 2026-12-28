import { cookies } from 'next/headers';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { auth } from '@/lib/auth';
import type { PulseUser } from '@/lib/auth-types';
import { humanAccessFor, sessionIdTokenClaims } from '@/lib/human/token';
import { isFeatureEnabled } from '@/lib/modules';
import {
  confirmPublishRoles,
  confirmRoute,
  decodeTokenClaims,
  type ResignReason,
} from '@/lib/website/publish-roles';
import { idTokenClaims, STEPUP_COOKIE, unsealStepup } from '@/lib/website/stepup';
import { ConfirmPanel } from './confirm-panel';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Confirm website publish · Pulse',
  description: 'Confirm a production publish with your Pulse session.',
};

const ERRORS: Record<string, string> = {
  state:
    'The sign-in response did not match this confirmation (another tab or an old link). Start again from the Website page.',
  login:
    'Keycloak could not re-authenticate this account. This happens when your sign-in goes through an identity provider such as Google, which cannot redo the re-authentication Keycloak asks for here. A spoke-admin or hub-admin confirms without this step — ask one — or sign in with a tenant-realm password account.',
  denied: 'The sign-in was cancelled or refused.',
  token: 'The fresh sign-in could not be verified for this confirmation.',
  discovery: 'The sign-in service could not be reached.',
  brokered:
    'This account signs in through an identity provider (for example Google), which cannot complete the extra Keycloak re-authentication this confirmation asks for. A spoke-admin or hub-admin confirms without it — ask one — or sign in with a tenant-realm password account.',
};

/** What went wrong with the stored sign-in token, in words for the re-sign-in panel. */
const RESIGN_REASON: Record<Exclude<ResignReason, 'role-stale'>, string> = {
  'token-none':
    'this session was signed in before Pulse began storing one, so it has no token to confirm with',
  'token-reauth': 'Keycloak refused the stored token, so it can no longer be used to confirm',
  'token-retry': 'the stored token could not be refreshed just now, so it is not usable yet',
};

/**
 * Publisher confirmation (plan 2.4). A spoke-admin or hub-admin session with a usable token confirms
 * directly (2026-10-29: no second Keycloak login; the decision carries that session token and the
 * confirmation nonce from the sealed cookie). The role is recomputed at confirm time from the current ID
 * and access tokens as well as the session's sign-in snapshot (2026-11-01: a 14-day session can predate
 * the group grant, and a session without a publish role keeps no token to recheck). The same
 * roles with a missing or dead token (none, refresh refused, transient retry) are asked for an ordinary
 * Pulse re-sign-in that returns here — never the step-up, which (prompt=login, max_age=0) cannot complete
 * for an identity-provider-brokered Keycloak user (2026-10-30). No publish role anywhere, but only
 * sign-in-time evidence to go on (no usable token, an old ID token), is one ordinary re-sign-in that
 * fetches current claims; with current evidence it is a readable refusal (2026-11-01). Never the Keycloak
 * step-up, which could only loop.
 * The tokens themselves never leave the server.
 */
export default async function ConfirmPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!isFeatureEnabled('websiteReview')) notFound();
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  const sp = await searchParams;
  const c = typeof sp.c === 'string' ? sp.c : '';
  if (!user)
    redirect(`/auth/signin?callbackUrl=${encodeURIComponent(`/website/publish/confirm?c=${c}`)}`);
  const error =
    typeof sp.error === 'string'
      ? (ERRORS[sp.error] ?? 'The confirmation could not continue.')
      : null;
  const secret = process.env.PULSE_AUTH_SECRET || process.env.AUTH_SECRET || '';
  const stepup = secret ? unsealStepup((await cookies()).get(STEPUP_COOKIE)?.value, secret) : null;
  const valid =
    stepup &&
    stepup.purpose !== 'site-setup' &&
    stepup.userId === user.id &&
    stepup.confirmationId === c
      ? stepup
      : null;

  if (!valid || error) {
    return (
      <div className="mx-auto max-w-2xl space-y-4 py-6">
        <h1 className="text-2xl font-extrabold text-brand-purple">Confirmation unavailable</h1>
        <p role="alert" className="text-sm text-brand-ink-soft">
          {error ??
            'This confirmation expired, was already used, or belongs to another tab. Confirmations last five minutes.'}
        </p>
        <Link
          href="/website"
          className="inline-flex rounded-full bg-brand-purple px-5 py-2 text-sm font-semibold text-brand-surface"
        >
          Back to Website
        </Link>
      </div>
    );
  }

  const access = await humanAccessFor('spoke');
  // Recompute the publish roles from the current tokens, not only the session's sign-in snapshot.
  // A completed step-up's ID token is current evidence too.
  const { roles, sources, current } = confirmPublishRoles(user.roles, {
    idToken: await sessionIdTokenClaims(),
    accessToken: decodeTokenClaims(access.token),
    stepupIdToken: decodeTokenClaims(valid.idToken),
  });
  const decision = confirmRoute(valid.action, roles, access, current);
  // Server-side trace of which path was chosen and why, and which claim sources were checked — names and
  // types only. No token material, no user email, no group values.
  console.info(
    `[website-confirm] c=${c} action=${valid.action} route=${decision.route} reason=${decision.reason} sources=${sources.join(',')}`,
  );

  if (decision.route === 'resign') {
    const callbackUrl = `/website/publish/confirm?c=${encodeURIComponent(c)}`;
    return (
      <div className="mx-auto max-w-2xl space-y-4 py-6">
        <h1 className="text-2xl font-extrabold text-brand-purple">Renew your sign-in to confirm</h1>
        <p role="status" className="text-sm text-brand-ink-soft">
          {decision.reason === 'role-stale' ? (
            <>
              You are signed in as <span className="font-semibold">{user.email}</span>, and this
              sign-in does not show the spoke-admin or hub-admin role this decision needs. It may
              predate a recent grant, so Pulse checks once more with a fresh sign-in.
            </>
          ) : (
            <>
              You are signed in as <span className="font-semibold">{user.email}</span> with the
              right role for this decision, but {RESIGN_REASON[decision.reason]}.
            </>
          )}{' '}
          Sign in again and you will come straight back here to confirm with your session — no extra
          Keycloak verification is asked for. Confirmations last five minutes, so do not linger on
          the way.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <a
            href={`/auth/signin?callbackUrl=${encodeURIComponent(callbackUrl)}`}
            className="inline-flex items-center gap-2 rounded-full bg-brand-purple px-6 py-2.5 text-sm font-semibold text-brand-surface"
          >
            <span aria-hidden className="material-symbol text-lg">
              lock
            </span>
            Sign in again
          </a>
          <Link
            href="/website"
            className="text-sm font-semibold text-brand-ink-soft hover:underline"
          >
            Back to Website
          </Link>
        </div>
      </div>
    );
  }

  if (decision.route === 'refuse') {
    // No publish role in any checked source. A readable refusal, never the step-up redirect: a non-admin
    // sent to the Keycloak step-up (prompt=login, max_age=0) can only loop on its login page.
    const callbackUrl = `/website/publish/confirm?c=${encodeURIComponent(c)}`;
    return (
      <div className="mx-auto max-w-2xl space-y-4 py-6">
        <h1 className="text-2xl font-extrabold text-brand-purple">
          This account cannot confirm this decision
        </h1>
        <p role="alert" className="text-sm text-brand-ink-soft">
          Only a spoke-admin of this spoke, or a hub-admin, can approve, request changes, withdraw
          or cancel a production publish. Your sign-in shows neither role, so the decision is
          refused here rather than sent to another Keycloak sign-in. If the role was granted to you
          recently, sign out and sign in again — a fresh sign-in picks it up — and return to this
          page. Otherwise, ask a spoke-admin or hub-admin to confirm it.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <a
            href={`/auth/signin?callbackUrl=${encodeURIComponent(callbackUrl)}`}
            className="inline-flex items-center gap-2 rounded-full bg-brand-purple px-6 py-2.5 text-sm font-semibold text-brand-surface"
          >
            <span aria-hidden className="material-symbol text-lg">
              lock
            </span>
            Sign in again
          </a>
          <Link
            href="/website"
            className="text-sm font-semibold text-brand-ink-soft hover:underline"
          >
            Back to Website
          </Link>
        </div>
      </div>
    );
  }
  const viaSession = decision.route === 'session';
  const claims = idTokenClaims(valid.idToken);
  return (
    <ConfirmPanel
      confirmationId={valid.confirmationId}
      requestId={valid.requestId}
      action={valid.action}
      note={valid.note}
      summary={valid.summary}
      signedInAs={viaSession ? (user.email ?? null) : claims.email}
      sessionEmail={user.email ?? null}
      authTime={claims.authTime}
      viaSession={viaSession}
      expiresAt={valid.exp}
    />
  );
}
