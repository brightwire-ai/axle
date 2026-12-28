'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Notice } from '@/components/shared/pulse-ui';
import { cn } from '@/lib/utils';
import { formatWhen } from '@/lib/website/format';
import { STEPUP_MAX_AUTH_AGE_S, type StepupSummary } from '@/lib/website/stepup';
import { Facts, Panel, readJson } from '../../ui';

export interface ConfirmPanelProps {
  confirmationId: string;
  requestId: string;
  action: 'approve' | 'reject' | 'withdraw' | 'cancel';
  note: string | null;
  summary: StepupSummary;
  signedInAs: string | null;
  sessionEmail: string | null;
  /** ID token auth_time (epoch seconds), for the freshness hint only. Null on the session path. */
  authTime: number | null;
  /** True when the decision is confirmed with the existing session (no second Keycloak login). */
  viaSession: boolean;
  /** Epoch ms when this confirmation lapses. */
  expiresAt: number;
}

/** Freshness is a UX hint; the Control API checks auth_time against SITE_PUBLISH maxAuthAgeMinutes. */
function freshness(
  authTime: number | null,
  expiresAt: number,
  now: number,
  viaSession: boolean,
): { ok: boolean; text: string } {
  if (now > expiresAt) return { ok: false, text: 'This confirmation has lapsed.' };
  if (viaSession)
    return { ok: true, text: 'Confirmed with your current Pulse session — no second sign-in.' };
  if (authTime === null) return { ok: true, text: 'Signed in again just now.' };
  const age = Math.round(now / 1000 - authTime);
  if (age > STEPUP_MAX_AUTH_AGE_S)
    return { ok: false, text: 'Your fresh sign-in is older than 10 minutes.' };
  return {
    ok: true,
    text: `Signed in again ${age < 60 ? `${Math.max(age, 0)} seconds` : `${Math.round(age / 60)} minutes`} ago.`,
  };
}

export function ConfirmPanel({
  confirmationId,
  requestId,
  action,
  note,
  summary,
  signedInAs,
  sessionEmail,
  authTime,
  viaSession,
  expiresAt,
}: ConfirmPanelProps) {
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, []);
  const f = freshness(authTime, expiresAt, now, viaSession);
  const approving = action === 'approve';
  const withdrawing = action === 'withdraw';
  const cancelling = action === 'cancel';
  const title = approving
    ? 'Approve for production'
    : cancelling
      ? 'Cancel request'
      : withdrawing
        ? 'Withdraw request'
        : 'Request changes';

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await readJson(
        await fetch(`/api/website/publish/${action}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ confirmationId }),
        }),
      );
      window.location.assign(`/website?request=${encodeURIComponent(requestId)}`);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message.replace(/^Control API: /, '')
          : 'The Control API refused the decision',
      );
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-3xl space-y-5 py-6">
      <div>
        <p className="text-xs font-semibold uppercase tracking-wider text-brand-gold-deep">
          Website
        </p>
        <h1 className="mt-1 text-3xl font-extrabold text-brand-purple">{title}</h1>
        <p className="mt-2 text-sm text-brand-ink-soft">
          {approving
            ? 'This publishes exactly the build below to your public website. Check the host, commit and pages, then confirm.'
            : cancelling
              ? 'This cancels the waiting request. Nothing is published, and production is left as it is.'
              : withdrawing
                ? 'This closes the waiting request without publishing anything. You can then request a publish of the build the dev site serves now.'
                : 'Your note goes back to the team on the request; nothing is published.'}
        </p>
      </div>

      <Panel
        title={
          cancelling
            ? 'What this cancels'
            : withdrawing
              ? 'What this withdraws'
              : 'What this decision covers'
        }
        id="confirm-summary"
      >
        <Facts
          rows={
            withdrawing || cancelling
              ? [
                  ['Request', requestId.slice(0, 8)],
                  ['Commit it asked to publish', summary.sha],
                ]
              : [
                  ['Production host', summary.host],
                  ['Commit', summary.sha],
                  ['Dev build time', summary.builtAt ? formatWhen(summary.builtAt) : null],
                  ['Request', requestId.slice(0, 8)],
                ]
          }
        />
        {!withdrawing && !cancelling && (
          <>
            <h3 className="mt-4 text-xs font-bold uppercase tracking-wide text-brand-muted">
              Changed pages ({summary.changedRoutesTotal})
            </h3>
            {summary.changedRoutes.length ? (
              <ul className="mt-1 space-y-0.5 font-mono text-sm">
                {summary.changedRoutes.map((r, i) => (
                  <li
                    key={`${r.route ?? r.path}-${
                      // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
                      i
                    }`}
                  >
                    {r.route ?? r.path}
                  </li>
                ))}
                {summary.changedRoutesTotal > summary.changedRoutes.length && (
                  <li className="text-brand-muted">
                    and {summary.changedRoutesTotal - summary.changedRoutes.length} more
                  </li>
                )}
              </ul>
            ) : (
              <p className="mt-1 text-sm text-brand-muted">No page routes reported.</p>
            )}
          </>
        )}
        {!approving && note && (
          <>
            <h3 className="mt-4 text-xs font-bold uppercase tracking-wide text-brand-muted">
              Your note
            </h3>
            <p className="mt-1 whitespace-pre-wrap text-sm">{note}</p>
          </>
        )}
      </Panel>

      <div role="status" className="text-sm text-brand-ink-soft">
        {signedInAs ? (
          <>
            Signed in as <span className="font-semibold">{signedInAs}</span>.{' '}
          </>
        ) : null}
        {f.text}
        {!viaSession && signedInAs && sessionEmail && signedInAs !== sessionEmail.toLowerCase() ? (
          <span className="text-amber-800">
            {' '}
            This is not the account you use in Pulse ({sessionEmail}).
          </span>
        ) : null}
      </div>

      {error && <Notice role="alert" tone="error" notice={error} />}

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => void submit()}
          disabled={busy || !f.ok || Boolean(error)}
          className={cn(
            'touch-target inline-flex items-center gap-2 rounded-full px-6 py-2.5 text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-purple/40 disabled:cursor-not-allowed disabled:opacity-50',
            'bg-brand-purple text-brand-surface',
          )}
        >
          <span aria-hidden className="material-symbol text-lg">
            {approving ? 'verified' : cancelling ? 'cancel' : withdrawing ? 'undo' : 'send'}
          </span>
          {busy
            ? 'Sending…'
            : approving
              ? 'Approve for production'
              : cancelling
                ? 'Cancel request'
                : withdrawing
                  ? 'Withdraw request'
                  : 'Send feedback'}
        </button>
        {!f.ok && !viaSession && (
          <a
            href={`/auth/signin?callbackUrl=${encodeURIComponent(`/website/publish/confirm?c=${confirmationId}`)}`}
            className="touch-target text-sm font-semibold text-brand-purple hover:underline"
          >
            Sign in again
          </a>
        )}
        <Link
          href={error ? `/website?request=${encodeURIComponent(requestId)}` : '/website'}
          className="touch-target text-sm font-semibold text-brand-ink-soft hover:underline"
        >
          {error ? 'Back to Website' : 'Cancel'}
        </Link>
      </div>
    </div>
  );
}
