'use client';

import { useEffect, useRef, useState } from 'react';
import { Notice } from '@/components/shared/pulse-ui';
import type { PodStatus } from '@/components/status-badge';
import type { ControlApiRequest, SiteReviewStatus } from '@/lib/control-api-types';
import {
  isTerminal,
  type PublishBadge,
  pollDelayMs,
  publishState,
} from '@/lib/website/publish-status';
import { Badge, ExtLink, Panel, readJson } from './ui';

const RUNBOOK = 'https://github.com/brightwire-ai/axle/blob/main/docs/runbooks/site-module.md';

const BADGE: Record<PublishBadge, { status: PodStatus; label: string }> = {
  waiting: { status: 'unknown', label: 'waiting' },
  'changes-requested': { status: 'unknown', label: 'changes requested' },
  approved: { status: 'degraded', label: 'approved' },
  building: { status: 'degraded', label: 'building' },
  live: { status: 'healthy', label: 'live' },
  failed: { status: 'down', label: 'failed' },
};

export function PublishBadgeView({
  request,
  status,
  now,
}: {
  request: ControlApiRequest;
  status: SiteReviewStatus;
  now?: number;
}) {
  const s = publishState(request, status, now);
  const b = BADGE[s.badge];
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        <Badge status={b.status} label={b.label} />
        <span className="text-sm text-brand-ink">{s.detail}</span>
      </div>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
        <li>
          Request <span className="font-mono">{request.id.slice(0, 8)}</span>
        </li>
        {s.links.tag && (
          <li>
            <ExtLink href={s.links.tag}>Release tag</ExtLink>
          </li>
        )}
        {s.links.site && (
          <li>
            <ExtLink href={s.links.site}>Open the live site</ExtLink>
          </li>
        )}
        {s.badge === 'failed' && (
          <li>
            <ExtLink href={RUNBOOK}>Operator runbook</ExtLink>
          </li>
        )}
      </ul>
    </div>
  );
}

/**
 * Post-approval status (PRD F8): polls the request and the read model every
 * 10 s for five minutes, then every minute, until live, failed or changes
 * requested. "Live" only when production serves the SHA and verify passed.
 */
export function PublishTracker({
  requestId,
  status,
  onStatus,
}: {
  requestId: string;
  status: SiteReviewStatus;
  onStatus: (s: SiteReviewStatus) => void;
}) {
  const [request, setRequest] = useState<ControlApiRequest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const started = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    started.current = Date.now();
    async function tick() {
      try {
        const [r, st] = await Promise.all([
          readJson<{ request?: ControlApiRequest }>(
            await fetch(`/api/website/request?id=${encodeURIComponent(requestId)}`, {
              cache: 'no-store',
            }),
          ),
          readJson<{ status?: SiteReviewStatus }>(
            await fetch('/api/website/status', { cache: 'no-store' }),
          ),
        ]);
        if (cancelled) return;
        if (r.request) setRequest(r.request);
        if (st.status) onStatus(st.status);
        setError(null);
        if (r.request && st.status && isTerminal(publishState(r.request, st.status).badge)) return;
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : 'Status check failed');
      }
      if (!cancelled)
        timer = setTimeout(
          () => void tick(),
          pollDelayMs(Date.now() - (started.current ?? Date.now())),
        );
    }
    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [requestId, onStatus]);

  return (
    <Panel title="Publish status" id="publish-status">
      <div aria-live="polite">
        {request ? (
          <PublishBadgeView request={request} status={status} />
        ) : (
          <p className="text-sm text-brand-muted">Checking request {requestId.slice(0, 8)}…</p>
        )}
        {error && <Notice role="alert" tone="error" notice={error} className="mt-2" />}
      </div>
    </Panel>
  );
}
