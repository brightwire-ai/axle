'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Notice } from '@/components/shared/pulse-ui';
import type { PodStatus } from '@/components/status-badge';
import { Badge, Panel, readJson } from './ui';

/** module-optin site request as the setup BFF returns it (no payload, never the ID token). */
export interface SetupRequest {
  id: string;
  status: string;
  decisionNote: string | null;
}

const SETUP_ERRORS: Record<string, string> = {
  state: 'The sign-in answer did not match this browser. Start again.',
  login: 'The sign-in was not completed. Start again.',
  denied: 'The sign-in was cancelled or refused.',
  token: 'The sign-in could not be verified. Start again.',
  discovery: 'The sign-in service is unreachable right now. Try again in a minute.',
  brokered:
    'This account signs in through an identity provider (for example Google), which cannot complete the extra Keycloak re-authentication this step asks for. Sign in with a tenant-realm password account to request the website.',
};

const REQUEST_BADGE: Record<string, { status: PodStatus; label: string }> = {
  open: { status: 'unknown', label: 'filed' },
  'needs-human': { status: 'degraded', label: 'waiting for the hub' },
  approved: { status: 'degraded', label: 'provisioning' },
  applied: { status: 'healthy', label: 'provisioned' },
  rejected: { status: 'down', label: 'declined' },
  cancelled: { status: 'unknown', label: 'cancelled' },
  closed: { status: 'unknown', label: 'closed, not declined' },
};

/** Pure: ?setup= value -> notice text; null when there is nothing to say. */
export function setupNotice(setup: string | null | undefined): string | null {
  if (!setup?.startsWith('error-')) return null;
  return (
    SETUP_ERRORS[setup.slice('error-'.length)] ?? 'The sign-in could not continue. Start again.'
  );
}

export function SetupRequestView({ request }: { request: SetupRequest }) {
  const b = REQUEST_BADGE[request.status] ?? {
    status: 'unknown' as PodStatus,
    label: request.status,
  };
  return (
    <div className="space-y-1 text-sm">
      <div className="flex flex-wrap items-center gap-3">
        <Badge status={b.status} label={b.label} />
        <span>
          Request <span className="font-mono">{request.id.slice(0, 8)}</span>
        </span>
      </div>
      {request.decisionNote && <p className="text-brand-ink-soft">{request.decisionNote}</p>}
      {request.status === 'applied' && (
        <p className="text-brand-ink-soft">
          The website is being deployed. This page switches to the website review once Pulse
          restarts with the site module.
        </p>
      )}
    </div>
  );
}

/**
 * Website setup state (WR17, PRD S1): the flag is on but the spoke has no site
 * module. A signed-in tenant user runs the step-up sign-in; its fresh ID token files
 * `module-optin {module: "site"}`; then the request status is polled.
 */
export function WebsiteSetup({
  tenantName,
  canRequest,
  setup,
  trackRequestId,
}: {
  tenantName: string;
  canRequest: boolean;
  setup: string | null;
  trackRequestId: string | null;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(setupNotice(setup));
  const [request, setRequest] = useState<SetupRequest | null>(null);
  const [requestId, setRequestId] = useState<string | null>(trackRequestId);
  const submitted = useRef(false);

  const start = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const body = await readJson<{ next: string }>(
        await fetch('/api/website/setup/prepare', { method: 'POST' }),
      );
      window.location.assign(body.next);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not start the sign-in');
      setBusy(false);
    }
  }, []);

  // Back from the step-up sign-in: file the request once with the sealed ID token.
  useEffect(() => {
    if (setup !== 'signed-in' || !canRequest || submitted.current) return;
    submitted.current = true;
    setBusy(true);
    void (async () => {
      try {
        const body = await readJson<{ request: SetupRequest }>(
          await fetch('/api/website/setup', { method: 'POST' }),
        );
        setRequest(body.request);
        setRequestId(body.request.id);
        window.history.replaceState(
          null,
          '',
          `/website?setupRequest=${encodeURIComponent(body.request.id)}`,
        );
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Could not file the setup request');
      } finally {
        setBusy(false);
      }
    })();
  }, [setup, canRequest]);

  // Poll the request every 15 s until it is applied or rejected.
  useEffect(() => {
    if (!requestId) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const body = await readJson<{ request: SetupRequest }>(
          await fetch(`/api/website/setup?id=${encodeURIComponent(requestId)}`, {
            cache: 'no-store',
          }),
        );
        if (stop) return;
        setRequest(body.request);
        if (
          body.request.status === 'applied' ||
          body.request.status === 'rejected' ||
          body.request.status === 'closed' ||
          body.request.status === 'cancelled'
        )
          return;
      } catch (e) {
        if (!stop) setError(e instanceof Error ? e.message : 'Could not read the setup request');
      }
      if (!stop) timer = setTimeout(tick, 15_000);
    };
    void tick();
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
    };
  }, [requestId]);

  return (
    <div className="space-y-6 pb-10">
      <div>
        <p className="text-xs font-semibold uppercase tracking-wider text-brand-gold-deep">
          Website
        </p>
        <h1 className="mt-1 text-3xl font-extrabold text-brand-purple">{tenantName} website</h1>
        <p className="mt-2 max-w-2xl text-sm text-brand-ink-soft">
          This workspace does not have a website yet.
        </p>
      </div>
      {error && <Notice role="alert" tone="error" notice={error} />}
      <Panel title="Set up the website" id="website-setup">
        {request ? (
          <SetupRequestView request={request} />
        ) : requestId ? (
          <p className="text-sm text-brand-muted">Reading the setup request…</p>
        ) : canRequest ? (
          <div className="space-y-3 text-sm">
            <p className="max-w-2xl text-brand-ink-soft">
              Setting up creates a dev site and a production site for this workspace and lists you
              as the first publisher. You sign in again to confirm it is you; the request then goes
              to the hub.
            </p>
            <button
              type="button"
              onClick={start}
              disabled={busy}
              className="touch-target rounded-lg bg-brand-purple px-4 py-2 text-sm font-semibold text-white disabled:opacity-60"
            >
              {busy ? 'Working…' : 'Set up the website'}
            </button>
          </div>
        ) : (
          <Notice>Sign in to Pulse to set up the website.</Notice>
        )}
      </Panel>
    </div>
  );
}
