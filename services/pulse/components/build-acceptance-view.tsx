'use client';

import { useState } from 'react';
import { StatusBadge } from '@/components/status-badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  acceptanceStatusBadge,
  type BuildAcceptanceLine,
  type BuildAcceptanceRecord,
  type BuildAcceptanceViewer,
  lineMarkBadge,
  shortCommitSha,
} from '@/lib/build-acceptance';

export interface BuildAcceptanceViewProps {
  buildId: string;
  target: string;
  currentCommitSha: string;
  requester: string;
  acceptanceLines: BuildAcceptanceLine[];
  initialAcceptance: BuildAcceptanceRecord;
  viewer: BuildAcceptanceViewer;
  /** Optional custom fetch implementation (useful in tests). */
  fetchImpl?: typeof fetch;
}

/**
 * Pulse acceptance view for a Spoke Build Lane deliverable (PRD spoke-build-lane F9, Q5(c), L309).
 *
 * - Displays build target, exact commit SHA, acceptance lines with evidence marks, and current
 *   acceptance or voided status.
 * - Shows the Accept control ONLY when the signed-in user matches the build's `requester` or is
 *   an authorized `tenant_approver` (`viewer.canAccept === true`).
 * - Posts verified user acceptance bound to the exact commit SHA to `/api/builds/:buildId/acceptance`.
 */
export function BuildAcceptanceView({
  buildId,
  target,
  currentCommitSha,
  requester,
  acceptanceLines,
  initialAcceptance,
  viewer,
  fetchImpl,
}: BuildAcceptanceViewProps) {
  const [acceptance, setAcceptance] = useState<BuildAcceptanceRecord>(initialAcceptance);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const effectiveTarget = target || acceptance.target || 'build';
  const effectiveRequester = requester || acceptance.requester || '';
  const effectiveLines = acceptanceLines.length > 0 ? acceptanceLines : acceptance.acceptanceLines;
  const boundSha = currentCommitSha || acceptance.voidedByCommit || acceptance.commitSha || '';
  const isCurrentCommitAccepted =
    acceptance.accepted &&
    acceptance.status === 'accepted' &&
    (!boundSha || acceptance.commitSha?.toLowerCase() === boundSha.toLowerCase());

  const statusMeta = acceptanceStatusBadge(
    isCurrentCommitAccepted ? 'accepted' : acceptance.status === 'voided' ? 'voided' : 'pending',
  );

  // PL F9 & Q5(c): Show Accept control ONLY to the named requester or an authorized tenant approver,
  // and only when the current commit is not yet accepted (pending or voided by a newer commit).
  const showAcceptControl = viewer.canAccept && !isCurrentCommitAccepted && Boolean(boundSha);

  async function handleAccept() {
    if (!showAcceptControl || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const doFetch = fetchImpl ?? fetch;
      const res = await doFetch(`/api/builds/${encodeURIComponent(buildId)}/acceptance`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          commitSha: boundSha,
          requester: effectiveRequester,
          target: effectiveTarget,
          acceptanceLines: effectiveLines,
        }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        acceptance?: BuildAcceptanceRecord;
        error?: string;
      };
      if (!res.ok || !payload.acceptance) {
        setError(payload.error ?? `Acceptance failed (${res.status})`);
        return;
      }
      setAcceptance(payload.acceptance);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to record acceptance');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Card data-testid="build-acceptance-card">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <CardTitle>Build acceptance · {effectiveTarget}</CardTitle>
            <CardDescription>
              Build <span className="font-mono">{buildId}</span> · Commit{' '}
              <span className="font-mono" data-testid="build-commit-sha">
                {boundSha ? shortCommitSha(boundSha) : '—'}
              </span>
              {boundSha && boundSha.length > 8 ? (
                <span className="sr-only"> ({boundSha})</span>
              ) : null}
            </CardDescription>
          </div>
          <StatusBadge status={statusMeta.badgeStatus} label={statusMeta.label} />
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-3">
          <div>
            <dt className="text-xs font-medium uppercase tracking-wide text-brand-muted">Target</dt>
            <dd className="mt-0.5 font-medium" data-testid="build-target">
              {effectiveTarget}
            </dd>
          </div>
          <div>
            <dt className="text-xs font-medium uppercase tracking-wide text-brand-muted">
              Commit SHA
            </dt>
            <dd className="mt-0.5 font-mono text-xs break-all" data-testid="build-commit-full">
              {boundSha || '—'}
            </dd>
          </div>
          <div>
            <dt className="text-xs font-medium uppercase tracking-wide text-brand-muted">
              Requester
            </dt>
            <dd className="mt-0.5" data-testid="build-requester">
              {effectiveRequester || '—'}
            </dd>
          </div>
        </dl>

        {acceptance.status === 'voided' ? (
          <div
            role="alert"
            data-testid="acceptance-voided-banner"
            className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950"
          >
            Previous acceptance for commit{' '}
            <span className="font-mono">{shortCommitSha(acceptance.commitSha)}</span> was voided by
            newer commit{' '}
            <span className="font-mono">
              {shortCommitSha(acceptance.voidedByCommit ?? boundSha)}
            </span>
            . Re-acceptance is required for this commit.
          </div>
        ) : null}

        {isCurrentCommitAccepted ? (
          <div
            data-testid="acceptance-recorded-summary"
            className="rounded-md border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-950"
          >
            Accepted by <span className="font-semibold">{acceptance.acceptedBy}</span> (
            {acceptance.role === 'tenant_approver' ? 'tenant approver' : 'requester'}) for commit{' '}
            <span className="font-mono">{shortCommitSha(acceptance.commitSha)}</span>
            {acceptance.acceptedAt ? ` at ${acceptance.acceptedAt}` : ''}.
          </div>
        ) : null}

        <div>
          <h4 className="mb-2 text-sm font-semibold text-brand-purple">Acceptance lines</h4>
          {effectiveLines.length === 0 ? (
            <p className="text-sm text-brand-muted">No acceptance lines recorded for this build.</p>
          ) : (
            <ul className="divide-y divide-brand-border rounded-md border border-brand-border">
              {effectiveLines.map((line) => {
                const mark = lineMarkBadge(line.status);
                return (
                  <li
                    key={line.id}
                    data-testid={`acceptance-line-${line.id}`}
                    className="flex flex-wrap items-start justify-between gap-2 px-3 py-2.5 text-sm"
                  >
                    <div className="min-w-0 flex-1">
                      <span className="mr-2 font-mono font-semibold text-brand-purple">
                        {line.id}
                      </span>
                      <span>{line.text}</span>
                      {line.evidence ? (
                        <p className="mt-1 text-xs text-brand-muted">
                          Evidence: <span className="font-mono">{line.evidence}</span>
                        </p>
                      ) : null}
                    </div>
                    <StatusBadge status={mark.badgeStatus} label={mark.label} />
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {error ? (
          <div
            role="alert"
            data-testid="acceptance-error"
            className="rounded-md border border-red-300 bg-red-50 px-4 py-2 text-sm text-red-900"
          >
            {error}
          </div>
        ) : null}
      </CardContent>

      <CardFooter className="flex flex-wrap items-center justify-between gap-3">
        {showAcceptControl ? (
          <Button
            type="button"
            data-testid="accept-build-button"
            disabled={submitting}
            onClick={handleAccept}
          >
            {submitting ? 'Recording acceptance…' : `Accept commit ${shortCommitSha(boundSha)}`}
          </Button>
        ) : isCurrentCommitAccepted ? (
          <p className="text-xs text-brand-muted">
            Acceptance is recorded and bound to commit{' '}
            <span className="font-mono">{shortCommitSha(acceptance.commitSha)}</span>.
          </p>
        ) : (
          <p className="text-xs text-brand-muted" data-testid="acceptance-readonly-note">
            Only the named requester ({effectiveRequester || 'unset'}) or an authorized tenant
            approver may accept this build.
          </p>
        )}
      </CardFooter>
    </Card>
  );
}
