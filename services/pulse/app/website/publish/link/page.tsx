import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { auth } from '@/lib/auth';
import type { PulseUser } from '@/lib/auth-types';
import { controlApi } from '@/lib/control-api';
import type { SiteChangedRoute } from '@/lib/control-api-types';
import { humanAccessFor } from '@/lib/human/token';
import { isFeatureEnabled } from '@/lib/modules';
import {
  describeApproveLink,
  linkCallback,
  recentRollbackTargets,
  releasesFromHistory,
} from '@/lib/website/approve-link';
import { formatWhen, sameSha, shortSha } from '@/lib/website/format';
import { LinkButton } from './link-button';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Approve website publish · Pulse',
  description: 'Approve or request a production publish with your Pulse session.',
};

function one(value: string | string[] | undefined): string {
  return typeof value === 'string' ? value : '';
}

/**
 * Stable approve link (plan 4.1). GET signs the person in and shows the commit, human-readable
 * release context (timestamp, approver, PR summaries, changed pages), and one button.
 * For rollback links, also lists up to 5 recent known-good releases to pick from.
 * Opening the link never files and never approves.
 */
export default async function PublishLinkPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!isFeatureEnabled('websiteReview')) notFound();
  const sp = await searchParams;
  const intent = one(sp.intent);
  const shaQuery = one(sp.sha);
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user)
    redirect(`/auth/signin?callbackUrl=${encodeURIComponent(linkCallback(intent, shaQuery))}`);

  const api = controlApi();
  const status = await api.getSiteReviewStatus();
  const releases =
    intent === 'rollback'
      ? releasesFromHistory(await api.getSiteReviewHistory({ env: 'prod' }))
      : [];
  const access = await humanAccessFor('spoke');
  const view = describeApproveLink({
    intent,
    shaQuery,
    status,
    releases,
    roles: user.roles,
    email: user.email,
    hasAccessToken: Boolean(access.token),
  });
  const title =
    view.intent === 'rollback'
      ? 'Roll the website back'
      : view.intent === 'publish'
        ? 'Publish the website'
        : 'Website publish';
  const showDev = Boolean(view.devSha) && view.devSha !== view.shownSha;

  const targetRelease =
    view.intent === 'rollback' && view.shownSha
      ? (releases.find((r) => sameSha(r.sha, view.shownSha)) ?? null)
      : null;
  const rollbackTargets =
    view.intent === 'rollback' ? recentRollbackTargets(releases, view.productionSha, 5) : [];

  let changedRoutes: SiteChangedRoute[] = [];
  if (view.intent === 'publish') {
    changedRoutes = status.candidate.changedRoutes ?? [];
  } else if (
    view.intent === 'rollback' &&
    view.productionSha &&
    view.shownSha &&
    typeof api.compareSiteReview === 'function' &&
    !sameSha(view.productionSha, view.shownSha)
  ) {
    try {
      const cmp = await api.compareSiteReview(view.shownSha, view.productionSha);
      changedRoutes = cmp.changedRoutes ?? [];
    } catch {
      changedRoutes = [];
    }
  }

  const summaryItems =
    view.intent === 'publish'
      ? (status.candidate.prs ?? []).map((p) => p.title).filter((t): t is string => Boolean(t))
      : (targetRelease?.prs ?? []).map((p) => p.title).filter((t): t is string => Boolean(t));

  return (
    <div className="mx-auto max-w-2xl space-y-5 py-6">
      <div>
        <p className="text-xs font-semibold uppercase tracking-wider text-brand-gold-deep">
          Website
        </p>
        <h1 className="mt-1 text-3xl font-extrabold text-brand-purple">{title}</h1>
        <p className="mt-2 text-sm text-brand-ink-soft">
          {view.intent === 'rollback'
            ? 'This rolls production back to the selected release below. Nothing changes until you press the button.'
            : 'This publishes the reviewed website update below to production. Nothing changes until you press the button.'}
        </p>
      </div>

      <div className="space-y-4 rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-5 shadow-[var(--shadow-brand-sm)]">
        <dl className="space-y-2 text-sm">
          <div className="flex justify-between gap-3">
            <dt className="text-brand-muted">
              {view.intent === 'rollback' ? 'Target release' : 'Commit'}
            </dt>
            <dd className="text-right font-mono" data-commit={view.shownSha || ''}>
              {shortSha(view.shownSha)}
              {targetRelease?.tag ? (
                <span className="ml-2 text-xs text-brand-muted">{targetRelease.tag}</span>
              ) : null}
            </dd>
          </div>
          {targetRelease?.at ? (
            <div className="flex justify-between gap-3">
              <dt className="text-brand-muted">Originally published</dt>
              <dd className="text-right text-brand-ink">{formatWhen(targetRelease.at)}</dd>
            </div>
          ) : view.intent === 'publish' && status.dev.manifest?.builtAt ? (
            <div className="flex justify-between gap-3">
              <dt className="text-brand-muted">Dev build time</dt>
              <dd className="text-right text-brand-ink">
                {formatWhen(status.dev.manifest.builtAt)}
              </dd>
            </div>
          ) : null}
          {targetRelease?.approver ? (
            <div className="flex justify-between gap-3">
              <dt className="text-brand-muted">Approved by</dt>
              <dd className="text-right text-brand-ink">{targetRelease.approver}</dd>
            </div>
          ) : null}
          <div className="flex justify-between gap-3">
            <dt className="text-brand-muted">Production</dt>
            <dd className="text-right font-mono" data-production={view.productionSha || ''}>
              {shortSha(view.productionSha)}
            </dd>
          </div>
          {showDev ? (
            <div className="flex justify-between gap-3">
              <dt className="text-brand-muted">Dev site</dt>
              <dd className="text-right font-mono" data-dev={view.devSha || ''}>
                {shortSha(view.devSha)}
              </dd>
            </div>
          ) : null}
        </dl>

        {summaryItems.length > 0 ? (
          <div className="border-t border-brand-border pt-3">
            <h2 className="text-xs font-bold uppercase tracking-wide text-brand-muted">
              Summary of changes
            </h2>
            <ul className="mt-1.5 list-disc space-y-1 pl-5 text-sm text-brand-ink">
              {summaryItems.slice(0, 8).map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        ) : null}

        {changedRoutes.length > 0 ? (
          <div className="border-t border-brand-border pt-3">
            <h2 className="text-xs font-bold uppercase tracking-wide text-brand-muted">
              {view.intent === 'rollback'
                ? `Pages that will change or revert (${changedRoutes.length})`
                : `Changed pages (${changedRoutes.length})`}
            </h2>
            <ul className="mt-1.5 space-y-1 font-mono text-xs text-brand-ink-soft">
              {changedRoutes.slice(0, 12).map((r, i) => (
                <li
                  key={`${r.route ?? r.path}-${
                    // biome-ignore lint/suspicious/noArrayIndexKey: route/path pairs may repeat for renames
                    i
                  }`}
                >
                  {r.route ?? r.path}
                </li>
              ))}
              {changedRoutes.length > 12 ? (
                <li className="text-brand-muted">and {changedRoutes.length - 12} more</li>
              ) : null}
            </ul>
          </div>
        ) : null}
      </div>

      {view.waitingOther ? (
        <p role="status" className="text-sm text-brand-ink-soft">
          A different publish is already waiting ({shortSha(view.waitingOther.sha)}). This click
          does not approve that request.
        </p>
      ) : null}
      {view.reason ? (
        <p role="status" className="text-sm text-brand-ink-soft">
          {view.reason}
        </p>
      ) : null}
      {view.decision === 'request' && view.intent ? (
        <p className="text-sm text-brand-ink-soft">
          A spoke-admin approves by opening this same link.
        </p>
      ) : null}
      {view.signIn ? (
        <a
          href={`/auth/signin?callbackUrl=${encodeURIComponent(view.callbackPath)}`}
          className="inline-flex items-center gap-2 rounded-full bg-brand-purple px-6 py-2.5 text-sm font-semibold text-brand-surface"
        >
          Sign in again
        </a>
      ) : null}
      {view.enabled && view.buttonLabel && view.intent && view.sha ? (
        <LinkButton intent={view.intent} sha={view.sha} label={view.buttonLabel} />
      ) : view.buttonLabel ? (
        <button
          type="button"
          disabled
          className="inline-flex rounded-full bg-brand-purple px-6 py-2.5 text-sm font-semibold text-brand-surface opacity-50"
        >
          {view.buttonLabel}
        </button>
      ) : null}

      {view.intent === 'rollback' && rollbackTargets.length > 1 ? (
        <div className="rounded-[var(--radius-card)] border border-brand-border bg-brand-surface p-4">
          <h2 className="text-xs font-bold uppercase tracking-wide text-brand-muted">
            Choose a different recent release
          </h2>
          <ul className="mt-2 divide-y divide-brand-border text-sm">
            {rollbackTargets.map((rel) => {
              const selected = sameSha(rel.sha, view.shownSha);
              return (
                <li
                  key={rel.sha}
                  className="flex flex-wrap items-center justify-between gap-2 py-2"
                >
                  <div className="min-w-0">
                    <span className="font-semibold text-brand-ink">
                      {rel.prs?.[0]?.title ?? `Release ${shortSha(rel.sha)}`}
                    </span>
                    <div className="text-xs text-brand-muted">
                      {rel.at ? formatWhen(rel.at) : 'date unknown'}
                      {rel.approver ? ` · ${rel.approver}` : ''}
                      <span className="ml-2 font-mono">{shortSha(rel.sha)}</span>
                    </div>
                  </div>
                  {selected ? (
                    <span className="rounded-full bg-brand-purple/10 px-2.5 py-0.5 text-xs font-semibold text-brand-purple">
                      Selected
                    </span>
                  ) : (
                    <Link
                      href={`/website/publish/link?intent=rollback&sha=${encodeURIComponent(rel.sha)}`}
                      className="text-xs font-semibold text-brand-purple hover:underline"
                    >
                      Select
                    </Link>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      <Link
        href="/website"
        className="block text-sm font-semibold text-brand-ink-soft hover:underline"
      >
        Back to Website
      </Link>
    </div>
  );
}
