'use client';

import { useRef, useState } from 'react';
import {
  DEPLOYMENT_APP_NAME_RE,
  type DeploymentAppDrift,
  type DeploymentAppInitiateResponse,
  type DeploymentAppStatus,
  GITHUB_ORG_RE,
  safeGithubAppUrl,
  safeGithubManifestActionUrl,
  safeGithubOrgSettingsUrl,
} from '@/lib/deployment-github-app';

function StatusPill({ present, label }: { present: boolean; label: string }) {
  return (
    <span
      className={
        present
          ? 'inline-flex items-center gap-1 rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 font-mono text-[11px] font-medium text-emerald-900'
          : 'inline-flex items-center gap-1 rounded-full border border-slate-300 bg-slate-100 px-2 py-0.5 font-mono text-[11px] font-medium text-slate-700'
      }
    >
      <span aria-hidden="true">{present ? '✓' : '○'}</span>
      {label}
    </span>
  );
}

export interface DeploymentAppCallbackNotice {
  kind: 'success' | 'error';
  message: string;
}

function DriftSummary({ drift }: { drift: DeploymentAppDrift }) {
  if (!drift.checked) {
    return (
      <p className="text-xs text-brand-ink-soft">
        {drift.reason === 'disabled'
          ? 'Live drift checking is off. Enable controlApi.githubDeploymentApp.enabled to check permissions and repository scope.'
          : 'Live drift check awaits App credentials in Control API.'}
      </p>
    );
  }
  const installFix = safeGithubOrgSettingsUrl(drift.fixUrls?.installationSettings);
  const permsFix = safeGithubOrgSettingsUrl(drift.fixUrls?.permissionsSettings);
  if (drift.ok) {
    return (
      <div className="rounded border border-emerald-300 bg-emerald-50 p-3 text-xs text-emerald-950">
        Contract verified: <code>repository_selection: selected</code>, all required permissions
        granted, and exact repository set matched.
      </div>
    );
  }
  return (
    <div className="space-y-2 rounded border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950">
      <div className="font-semibold">Drift detected against canonical contract</div>
      <ul className="list-disc space-y-1 pl-4">
        {drift.errors.map((e) => (
          <li key={e}>{e}</li>
        ))}
        {drift.missingPermissions &&
          Object.entries(drift.missingPermissions).map(([k, v]) => (
            <li key={`miss-${k}`}>
              Missing permission:{' '}
              <code>
                {k}: {v}
              </code>
            </li>
          ))}
        {drift.insufficientPermissions &&
          Object.entries(drift.insufficientPermissions).map(([k, v]) => (
            <li key={`ins-${k}`}>
              Insufficient permission: <code>{k}</code> (granted <code>{v.granted}</code>, need{' '}
              <code>{v.required}</code>)
            </li>
          ))}
        {drift.forbiddenPermissions &&
          Object.entries(drift.forbiddenPermissions).map(([k, v]) => (
            <li key={`forb-${k}`}>
              Forbidden permission:{' '}
              <code>
                {k}: {v}
              </code>
            </li>
          ))}
        {drift.excessPermissions &&
          Object.entries(drift.excessPermissions).map(([k, v]) => (
            <li key={`exc-${k}`}>
              Excess permission:{' '}
              <code>
                {k}: {v}
              </code>
            </li>
          ))}
        {drift.missingRepos && drift.missingRepos.length > 0 && (
          <li>
            Missing repos: <code>{drift.missingRepos.join(', ')}</code>
          </li>
        )}
        {drift.extraRepos && drift.extraRepos.length > 0 && (
          <li>
            Extra repos: <code>{drift.extraRepos.join(', ')}</code>
          </li>
        )}
      </ul>
      <div className="flex flex-wrap gap-3 pt-1">
        {permsFix && (
          <a
            href={permsFix}
            target="_blank"
            rel="noopener noreferrer"
            className="font-semibold underline"
          >
            Fix permissions on GitHub
          </a>
        )}
        {installFix && (
          <a
            href={installFix}
            target="_blank"
            rel="noopener noreferrer"
            className="font-semibold underline"
          >
            Fix repository selection on GitHub
          </a>
        )}
      </div>
    </div>
  );
}

/**
 * Deployment GitHub App (`control-api`) onboarding, drift check, Enterprise IT handoff,
 * and read-only token policy summary (/admin/github, #1875).
 */
export function DeploymentAppCard({
  status: initialStatus,
  errorNotice = null,
  callbackNotice = null,
  initiateUrl = '/api/hub/github/deployment-app/initiate',
  discoverUrl = '/api/hub/github/deployment-app/discover',
  importUrl = '/api/hub/github/deployment-app/import',
  onNavigateForm,
}: {
  status: DeploymentAppStatus | null;
  errorNotice?: string | null;
  callbackNotice?: DeploymentAppCallbackNotice | null;
  initiateUrl?: string;
  discoverUrl?: string;
  importUrl?: string;
  onNavigateForm?: (payload: DeploymentAppInitiateResponse) => void;
}) {
  const [status, setStatus] = useState<DeploymentAppStatus | null>(initialStatus);
  const [org, setOrg] = useState(initialStatus?.org ?? '');
  const [appName, setAppName] = useState('');
  const [importAppId, setImportAppId] = useState('');
  const [importInstallId, setImportInstallId] = useState('');
  const [importPem, setImportPem] = useState('');
  const [working, setWorking] = useState<'initiate' | 'discover' | 'import' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [driftOverride, setDriftOverride] = useState<DeploymentAppDrift | null>(null);
  const [pendingPost, setPendingPost] = useState<{ actionUrl: string; manifest: string } | null>(
    null,
  );
  const formRef = useRef<HTMLFormElement | null>(null);

  if (errorNotice) {
    return (
      <section
        aria-label="Deployment GitHub App"
        className="space-y-3 rounded-xl border border-brand-border p-4"
      >
        <h2 className="text-lg font-semibold text-brand-purple">Deployment GitHub App</h2>
        <div
          role="alert"
          className="rounded border border-red-300 bg-red-50 p-3 text-xs text-red-900"
        >
          {errorNotice}
        </div>
      </section>
    );
  }

  if (!status) {
    return (
      <section
        aria-label="Deployment GitHub App"
        className="space-y-2 rounded-xl border border-brand-border p-4"
      >
        <h2 className="text-lg font-semibold text-brand-purple">Deployment GitHub App</h2>
        <p className="text-xs text-brand-ink-soft">Deployment GitHub App status is unavailable.</p>
      </section>
    );
  }

  const trimmedOrg = org.trim();
  const trimmedName = appName.trim();
  const canInitiate =
    status.enabled &&
    status.secretsConfigured &&
    GITHUB_ORG_RE.test(trimmedOrg) &&
    (!trimmedName || DEPLOYMENT_APP_NAME_RE.test(trimmedName)) &&
    working === null;

  const activeDrift = driftOverride ?? status.drift;
  const htmlUrl = safeGithubAppUrl(status.app.htmlUrl);
  const installUrl = safeGithubAppUrl(status.app.installUrl);
  const permsUrl = safeGithubOrgSettingsUrl(status.app.permissionsUrl);
  const installSettingsUrl = safeGithubOrgSettingsUrl(status.app.installationSettingsUrl);

  async function handleInitiate(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!canInitiate) return;
    setWorking('initiate');
    setActionError(null);
    setActionSuccess(null);
    try {
      const res = await fetch(initiateUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ org: trimmedOrg, ...(trimmedName ? { appName: trimmedName } : {}) }),
      });
      const payload = (await res
        .json()
        .catch(() => ({}))) as Partial<DeploymentAppInitiateResponse> & {
        error?: string;
      };
      if (!res.ok) {
        setActionError(payload.error || 'Could not start GitHub App creation.');
        return;
      }
      const actionUrl = safeGithubManifestActionUrl(payload.actionUrl);
      if (!actionUrl || typeof payload.manifest !== 'string') {
        setActionError('GitHub manifest URL returned by server was invalid.');
        return;
      }
      const validated = payload as DeploymentAppInitiateResponse;
      if (onNavigateForm) {
        onNavigateForm(validated);
        return;
      }
      setPendingPost({ actionUrl, manifest: payload.manifest });
      requestAnimationFrame(() => formRef.current?.submit());
    } finally {
      setWorking(null);
    }
  }

  async function handleDiscover() {
    if (!status?.enabled || working !== null) return;
    setWorking('discover');
    setActionError(null);
    setActionSuccess(null);
    try {
      const res = await fetch(discoverUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...(trimmedOrg ? { org: trimmedOrg } : {}) }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        error?: string;
        installationId?: string;
        drift?: DeploymentAppDrift;
      };
      if (payload.drift) setDriftOverride(payload.drift);
      if (!res.ok) {
        setActionError(payload.error || 'Installation discovery failed.');
        return;
      }
      setActionSuccess(
        `Verified and stored installation ID ${payload.installationId || ''}. Restart Control API once secrets sync.`,
      );
      setStatus((prev) =>
        prev
          ? {
              ...prev,
              step: 'ready',
              secrets: {
                ...prev.secrets,
                installId: { ...prev.secrets.installId, present: true },
              },
            }
          : prev,
      );
    } finally {
      setWorking(null);
    }
  }

  async function handleImport(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!status?.enabled || working !== null) return;
    setWorking('import');
    setActionError(null);
    setActionSuccess(null);
    try {
      const res = await fetch(importUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...(trimmedOrg ? { org: trimmedOrg } : {}),
          appId: importAppId.trim(),
          installationId: importInstallId.trim(),
          privateKeyPem: importPem,
        }),
      });
      setImportPem('');
      const payload = (await res.json().catch(() => ({}))) as {
        error?: string;
        installationId?: string;
        drift?: DeploymentAppDrift;
      };
      if (payload.drift) setDriftOverride(payload.drift);
      if (!res.ok) {
        setActionError(payload.error || 'Credential validation failed.');
        return;
      }
      setActionSuccess(
        `Verified and imported credentials for installation ${payload.installationId || ''}.`,
      );
    } finally {
      setWorking(null);
    }
  }

  return (
    <section
      aria-label="Deployment GitHub App"
      className="space-y-4 rounded-xl border border-brand-border p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold text-brand-purple">Deployment GitHub App</h2>
          <p className="text-xs text-brand-ink-soft">
            Customer-owned <code>control-api</code> writer App (contract v
            {status.contract.schemaVersion}). Argo CD stays separate on the fleet-only{' '}
            <code>argocd</code> reader App.
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <StatusPill present={status.secrets.appId.present} label="APP_ID" />
          <StatusPill present={status.secrets.privateKey.present} label="PRIVATE_KEY" />
          <StatusPill present={status.secrets.installId.present} label="INSTALL_ID" />
        </div>
      </div>

      {callbackNotice && (
        <div
          role={callbackNotice.kind === 'error' ? 'alert' : 'status'}
          className={
            callbackNotice.kind === 'error'
              ? 'rounded border border-red-300 bg-red-50 p-3 text-xs text-red-900'
              : 'rounded border border-emerald-300 bg-emerald-50 p-3 text-xs text-emerald-950'
          }
        >
          {callbackNotice.message}
        </div>
      )}
      {actionError && (
        <div
          role="alert"
          className="rounded border border-red-300 bg-red-50 p-3 text-xs text-red-900"
        >
          {actionError}
        </div>
      )}
      {actionSuccess && (
        <div
          role="status"
          className="rounded border border-emerald-300 bg-emerald-50 p-3 text-xs text-emerald-950"
        >
          {actionSuccess}
        </div>
      )}

      <DriftSummary drift={activeDrift} />

      {status.pending && (
        <div
          role="status"
          className="rounded border border-sky-300 bg-sky-50 p-3 text-xs text-sky-950"
        >
          Pending verification: <strong>{status.pending.appSlug}</strong> (ID{' '}
          <code>{status.pending.appId}</code>) is staged in memory — live secrets have not been
          modified.{' '}
          {safeGithubAppUrl(status.pending.installUrl) && (
            <a
              href={safeGithubAppUrl(status.pending.installUrl) || '#'}
              target="_blank"
              rel="noopener noreferrer"
              className="font-semibold underline"
            >
              Install staged App
            </a>
          )}{' '}
          then click <strong>Discover &amp; Verify</strong>.
        </div>
      )}

      <div className="flex flex-wrap gap-3 text-xs">
        {htmlUrl && (
          <a href={htmlUrl} target="_blank" rel="noopener noreferrer" className="underline">
            Open App
          </a>
        )}
        {installUrl && (
          <a href={installUrl} target="_blank" rel="noopener noreferrer" className="underline">
            Install App
          </a>
        )}
        {permsUrl && (
          <a href={permsUrl} target="_blank" rel="noopener noreferrer" className="underline">
            App permissions
          </a>
        )}
        {installSettingsUrl && (
          <a
            href={installSettingsUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="underline"
          >
            Installation settings
          </a>
        )}
      </div>

      <div className="space-y-2 rounded-lg border border-brand-border/60 p-3 text-xs">
        <div className="font-semibold">
          Contract scope (<code>{status.expectedRepos.join(', ') || 'fleet repo'}</code>)
        </div>
        <div className="flex flex-wrap gap-1.5">
          {Object.entries(status.contract.controlApi.requiredPermissions).map(([k, v]) => (
            <code key={k} className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px]">
              {k}: {v}
            </code>
          ))}
        </div>
      </div>

      {status.enabled && (
        <div className="space-y-3 rounded-lg border border-brand-border/60 p-3">
          <form onSubmit={handleInitiate} className="flex flex-wrap items-end gap-3 text-xs">
            <label className="flex flex-col gap-1">
              <span className="font-medium">GitHub organization</span>
              <input
                type="text"
                value={org}
                onChange={(e) => setOrg(e.target.value)}
                placeholder="example-org"
                className="rounded border border-slate-300 px-2 py-1"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-medium">App name (optional)</span>
              <input
                type="text"
                value={appName}
                onChange={(e) => setAppName(e.target.value)}
                placeholder="Acme Axle Control API"
                className="rounded border border-slate-300 px-2 py-1"
              />
            </label>
            <button
              type="submit"
              disabled={!canInitiate}
              className="rounded bg-brand-purple px-3 py-1.5 font-semibold text-white disabled:opacity-50"
            >
              {working === 'initiate' ? 'Preparing…' : 'Connect via GitHub'}
            </button>
            <button
              type="button"
              onClick={handleDiscover}
              disabled={working !== null}
              className="rounded border border-brand-purple px-3 py-1.5 font-semibold text-brand-purple disabled:opacity-50"
            >
              {working === 'discover' ? 'Checking…' : 'Discover & Verify'}
            </button>
          </form>
          {pendingPost && (
            <form ref={formRef} method="post" action={pendingPost.actionUrl} className="hidden">
              <input type="hidden" name="manifest" value={pendingPost.manifest} />
            </form>
          )}
        </div>
      )}

      <details className="rounded-lg border border-brand-border/60 p-3 text-xs">
        <summary className="cursor-pointer font-semibold">
          Enterprise IT handoff & CLI fallback
        </summary>
        <div className="mt-3 space-y-3">
          <div>
            <div className="font-medium">CLI drift check</div>
            <pre className="mt-1 overflow-x-auto rounded bg-slate-100 p-2 text-[11px]">
              {status.cliFallback.checkCommand}
            </pre>
          </div>
          <div>
            <div className="font-medium">GitHub CLI installation check</div>
            <pre className="mt-1 overflow-x-auto rounded bg-slate-100 p-2 text-[11px]">
              {status.cliFallback.ghApiCommand}
            </pre>
          </div>
          <div>
            <div className="font-medium">Manifest JSON (non-secret)</div>
            <pre className="mt-1 overflow-x-auto rounded bg-slate-100 p-2 text-[11px]">
              {JSON.stringify(status.enterpriseManifest, null, 2)}
            </pre>
          </div>
          {status.enabled && (
            <form onSubmit={handleImport} className="space-y-2 border-t pt-3">
              <div className="font-medium">
                Manual credential import (write-only, verified live)
              </div>
              <div className="flex flex-wrap gap-3">
                <input
                  type="text"
                  value={importAppId}
                  onChange={(e) => setImportAppId(e.target.value)}
                  placeholder="App ID"
                  className="rounded border border-slate-300 px-2 py-1"
                />
                <input
                  type="text"
                  value={importInstallId}
                  onChange={(e) => setImportInstallId(e.target.value)}
                  placeholder="Installation ID"
                  className="rounded border border-slate-300 px-2 py-1"
                />
              </div>
              <textarea
                value={importPem}
                onChange={(e) => setImportPem(e.target.value)}
                placeholder="-----BEGIN RSA PRIVATE KEY-----"
                rows={4}
                className="w-full rounded border border-slate-300 p-2 font-mono text-[11px]"
              />
              <button
                type="submit"
                disabled={working !== null}
                className="rounded border border-brand-purple px-3 py-1.5 font-semibold text-brand-purple disabled:opacity-50"
              >
                {working === 'import' ? 'Validating…' : 'Verify & Import'}
              </button>
            </form>
          )}
        </div>
      </details>

      <details className="rounded-lg border border-brand-border/60 p-3 text-xs">
        <summary className="cursor-pointer font-semibold">
          Token policy & recent activity ({status.recentMints.length})
        </summary>
        <div className="mt-2 space-y-2">
          <ul className="space-y-1">
            {status.tokenPolicy.consumers.map((c) => (
              <li key={c.component}>
                <strong>{c.component}</strong> — {c.scope} ({c.credential})
              </li>
            ))}
          </ul>
          {status.recentMints.length > 0 && (
            <ul className="border-t pt-2 font-mono text-[11px]">
              {status.recentMints.map((m) => (
                <li key={`${m.at ?? ''}-${m.event}-${m.actor}-${m.subject}`}>
                  {m.at || '—'} · {m.event} · {m.actor} · {m.subject}
                </li>
              ))}
            </ul>
          )}
        </div>
      </details>
    </section>
  );
}
