'use client';

import { useRef, useState } from 'react';
import {
  GITHUB_ORG_RE,
  PUBLISH_RUNNER_APP_NAME_RE,
  type PublishRunnerAppScope,
  type PublishRunnerAppStatus,
  type PublishRunnerDiscoverResult,
  type PublishRunnerInitiateResponse,
  safeGithubAppHtmlUrl,
  safeGithubAppInstallUrl,
  safeGithubManifestActionUrl,
} from '@/lib/publish-runner-app';

function SecretBadge({ label, present }: { label: string; present: boolean }) {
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

export interface PublishRunnerCallbackNotice {
  kind: 'success' | 'error';
  message: string;
}

/**
 * 1-click GitHub App Manifest wizard for Azure publish-runner onboarding (/admin/github, #2607).
 * Imports only client-safe helpers (`@/lib/publish-runner-app`). Never receives or handles PEMs.
 */
export function PublishRunnerWizardCard({
  status: initialStatus,
  errorNotice = null,
  callbackNotice = null,
  initiateUrl = '/api/hub/github/publish-runner/initiate',
  discoverUrl = '/api/hub/github/publish-runner/discover',
  onNavigateForm,
}: {
  status: PublishRunnerAppStatus | null;
  errorNotice?: string | null;
  callbackNotice?: PublishRunnerCallbackNotice | null;
  initiateUrl?: string;
  discoverUrl?: string;
  /** Optional test hook called instead of native form.submit() when launching GitHub. */
  onNavigateForm?: (payload: PublishRunnerInitiateResponse) => void;
}) {
  const [status, setStatus] = useState<PublishRunnerAppStatus | null>(initialStatus);
  const [org, setOrg] = useState(initialStatus?.defaultOrg ?? '');
  const [scope, setScope] = useState<PublishRunnerAppScope>('repo');
  const [appName, setAppName] = useState('');
  const [working, setWorking] = useState<'initiate' | 'discover' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [pendingPost, setPendingPost] = useState<{ actionUrl: string; manifest: string } | null>(
    null,
  );
  const formRef = useRef<HTMLFormElement | null>(null);

  if (errorNotice) {
    return (
      <section
        aria-label="Azure publish runner GitHub App wizard"
        className="space-y-3 rounded-xl border border-brand-border p-4"
      >
        <h2 className="text-lg font-semibold text-brand-purple">Azure publish runner GitHub App</h2>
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
        aria-label="Azure publish runner GitHub App wizard"
        className="space-y-2 rounded-xl border border-brand-border p-4"
      >
        <h2 className="text-lg font-semibold text-brand-purple">Azure publish runner GitHub App</h2>
        <p className="text-xs text-brand-ink-soft">
          Publish runner onboarding status is unavailable.
        </p>
      </section>
    );
  }

  const trimmedOrg = org.trim();
  const trimmedName = appName.trim();
  const orgValid = GITHUB_ORG_RE.test(trimmedOrg);
  const nameValid = !trimmedName || PUBLISH_RUNNER_APP_NAME_RE.test(trimmedName);
  const canInitiate = status.secretsConfigured && orgValid && nameValid && working === null;

  const hasAppCreds = status.secrets.appId.present && status.secrets.privateKey.present;
  const hasInstallId = status.secrets.installId.present;
  const installUrl = safeGithubAppInstallUrl(status.app.installUrl);
  const appHtmlUrl = safeGithubAppHtmlUrl(status.app.htmlUrl);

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
        body: JSON.stringify({
          org: trimmedOrg,
          scope,
          ...(trimmedName ? { appName: trimmedName } : {}),
        }),
      });
      const json = (await res.json().catch(() => null)) as
        | PublishRunnerInitiateResponse
        | { error?: string }
        | null;
      if (!res.ok || !json || !('actionUrl' in json)) {
        setActionError(
          (json && 'error' in json && typeof json.error === 'string' && json.error) ||
            `Could not start GitHub App manifest wizard (HTTP ${res.status}).`,
        );
        return;
      }
      const safeAction = safeGithubManifestActionUrl(json.actionUrl);
      if (!safeAction) {
        setActionError('Server returned an unexpected GitHub manifest URL.');
        return;
      }
      if (onNavigateForm) {
        onNavigateForm({ ...json, actionUrl: safeAction });
        return;
      }
      setPendingPost({ actionUrl: safeAction, manifest: json.manifest });
      requestAnimationFrame(() => {
        formRef.current?.submit();
      });
    } catch {
      setActionError('Network error while preparing the GitHub App manifest.');
    } finally {
      setWorking(null);
    }
  }

  async function handleDiscover() {
    if (working !== null) return;
    setWorking('discover');
    setActionError(null);
    setActionSuccess(null);
    try {
      const res = await fetch(discoverUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(orgValid ? { org: trimmedOrg } : {}),
      });
      const json = (await res.json().catch(() => null)) as
        | PublishRunnerDiscoverResult
        | { error?: string }
        | null;
      if (!res.ok || !json || !('installationId' in json)) {
        setActionError(
          (json && 'error' in json && typeof json.error === 'string' && json.error) ||
            `Could not discover GitHub App installation (HTTP ${res.status}).`,
        );
        return;
      }
      setStatus((prev) =>
        prev
          ? {
              ...prev,
              step: prev.configuredPublishRunner ? 'ready' : 'installed',
              secrets: {
                ...prev.secrets,
                installId: { ...prev.secrets.installId, present: true },
              },
              app: {
                ...prev.app,
                id: json.appId || prev.app.id,
                slug: json.appSlug || prev.app.slug,
                installationId: json.installationId,
              },
            }
          : prev,
      );
      setActionSuccess(
        `Saved Installation ID ${json.installationId} to the platform secret store.`,
      );
    } catch {
      setActionError('Network error while discovering the GitHub App installation.');
    } finally {
      setWorking(null);
    }
  }

  return (
    <section
      aria-label="Azure publish runner GitHub App wizard"
      className="space-y-4 rounded-xl border border-brand-border p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-brand-purple">
            Azure publish runner GitHub App
          </h2>
          <p className="mt-1 text-xs text-brand-ink-soft">
            Create a private, customer-owned least-privilege GitHub App for VNet-attached Azure
            publish runners without copying PEM private keys or running Key Vault CLI commands. Keys
            are written directly server-side under{' '}
            <code className="font-mono">platform--publish-runner--*</code> and never touch the
            browser.
          </p>
        </div>
        <span className="inline-flex items-center rounded-full border border-slate-300 bg-slate-50 px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-slate-700">
          {status.step === 'ready'
            ? 'Ready'
            : status.step === 'installed'
              ? 'Opt-in pending'
              : status.step === 'app-created'
                ? 'Install pending'
                : 'Not configured'}
        </span>
      </div>

      {callbackNotice ? (
        <div
          role={callbackNotice.kind === 'error' ? 'alert' : 'status'}
          className={
            callbackNotice.kind === 'error'
              ? 'rounded border border-red-300 bg-red-50 p-3 text-xs text-red-900'
              : 'rounded border border-emerald-300 bg-emerald-50 p-3 text-xs text-emerald-900'
          }
        >
          {callbackNotice.message}
        </div>
      ) : null}

      {actionError ? (
        <div
          role="alert"
          className="rounded border border-red-300 bg-red-50 p-3 text-xs text-red-900"
        >
          {actionError}
        </div>
      ) : null}

      {actionSuccess ? (
        <div
          role="status"
          className="rounded border border-emerald-300 bg-emerald-50 p-3 text-xs text-emerald-900"
        >
          {actionSuccess}
        </div>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <SecretBadge
          label={status.secrets.appId.keyVaultName}
          present={status.secrets.appId.present}
        />
        <SecretBadge
          label={status.secrets.privateKey.keyVaultName}
          present={status.secrets.privateKey.present}
        />
        <SecretBadge
          label={status.secrets.installId.keyVaultName}
          present={status.secrets.installId.present}
        />
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {/* Step 1: Create App */}
        <div className="space-y-3 rounded-lg border border-brand-border p-3">
          <div className="text-xs font-semibold text-slate-900">1. Create private GitHub App</div>
          <form onSubmit={handleInitiate} className="space-y-2.5">
            <label className="block text-xs">
              <span className="font-semibold text-slate-700">GitHub organization</span>
              <input
                type="text"
                name="publishRunner.org"
                value={org}
                disabled={!status.secretsConfigured || working !== null}
                placeholder="example-org"
                onChange={(e) => setOrg(e.target.value)}
                className="mt-1 block w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
              />
            </label>
            <fieldset className="space-y-1 text-xs">
              <legend className="font-semibold text-slate-700">Permission scope</legend>
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name="publishRunner.scope"
                  value="repo"
                  checked={scope === 'repo'}
                  disabled={!status.secretsConfigured || working !== null}
                  onChange={() => setScope('repo')}
                />
                <span>
                  Repo-scoped (administration: write — recommended; required for repo-scoped ARC and
                  GitHub Free orgs)
                </span>
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name="publishRunner.scope"
                  value="org"
                  checked={scope === 'org'}
                  disabled={!status.secretsConfigured || working !== null}
                  onChange={() => setScope('org')}
                />
                <span>Org-scoped (self-hosted runners: write)</span>
              </label>
            </fieldset>
            <label className="block text-xs">
              <span className="font-semibold text-slate-700">App name (optional)</span>
              <input
                type="text"
                name="publishRunner.appName"
                value={appName}
                disabled={!status.secretsConfigured || working !== null}
                placeholder={
                  orgValid
                    ? `axle-publish-runner-${trimmedOrg}`.slice(0, 34)
                    : 'axle-publish-runner'
                }
                onChange={(e) => setAppName(e.target.value)}
                className="mt-1 block w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
              />
            </label>
            <button
              type="submit"
              disabled={!canInitiate}
              className="w-full rounded bg-brand-purple px-3 py-1.5 text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
            >
              {working === 'initiate'
                ? 'Preparing manifest…'
                : hasAppCreds
                  ? 'Recreate GitHub App'
                  : 'Create GitHub App'}
            </button>
          </form>
          {/* Hidden POST form used for the standard GitHub App Manifest handshake */}
          <form
            ref={formRef}
            method="POST"
            action={pendingPost?.actionUrl ?? 'https://github.com/settings/apps/new'}
            className="hidden"
          >
            <input type="hidden" name="manifest" value={pendingPost?.manifest ?? ''} />
          </form>
        </div>

        {/* Step 2: Install & discover */}
        <div className="space-y-3 rounded-lg border border-brand-border p-3">
          <div className="text-xs font-semibold text-slate-900">2. Install on content repo(s)</div>
          {hasAppCreds ? (
            <div className="space-y-2 text-xs text-brand-ink-soft">
              <p>
                App stored:{' '}
                {appHtmlUrl ? (
                  <a
                    href={appHtmlUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="font-mono font-semibold text-brand-purple underline"
                  >
                    {status.app.slug}
                  </a>
                ) : (
                  <span className="font-mono">{status.app.slug || status.app.id || 'created'}</span>
                )}
                {status.app.id ? (
                  <span className="ml-1 font-mono text-[11px]">(ID {status.app.id})</span>
                ) : null}
              </p>
              {installUrl ? (
                <a
                  href={installUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex w-full items-center justify-center rounded border border-brand-purple px-3 py-1.5 text-xs font-semibold text-brand-purple"
                >
                  Install GitHub App
                </a>
              ) : null}
              <button
                type="button"
                disabled={working !== null}
                onClick={handleDiscover}
                className="w-full rounded bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
              >
                {working === 'discover'
                  ? 'Checking installations…'
                  : hasInstallId
                    ? 'Refresh Installation ID'
                    : 'Discover & save Installation ID'}
              </button>
              {status.app.installationId ? (
                <p className="font-mono text-[11px] text-emerald-900">
                  Installation ID: {status.app.installationId}
                </p>
              ) : null}
            </div>
          ) : (
            <p className="text-xs text-brand-ink-soft">
              Complete Step 1 first. Once GitHub creates the App, Control API stores its App ID and
              private key directly in the platform vault.
            </p>
          )}
        </div>

        {/* Step 3: Fleet opt-in handoff */}
        <div className="space-y-3 rounded-lg border border-brand-border p-3">
          <div className="text-xs font-semibold text-slate-900">3. Fleet opt-in PR</div>
          {hasAppCreds && hasInstallId ? (
            <div className="space-y-2 text-xs text-brand-ink-soft">
              <p>
                All three Key Vault credentials are in place. Propose the GitOps fleet PR below to
                set <code className="font-mono">cloud.azure.publishRunner</code> and add{' '}
                <code className="font-mono">arc-systems</code> and{' '}
                <code className="font-mono">arc-runners</code> to{' '}
                <code className="font-mono">platformSecrets.extraNamespaces</code>.
              </p>
              <a
                href="#capability-publish-runner"
                className="inline-flex w-full items-center justify-center rounded border border-emerald-700 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-900"
              >
                Configure in Platform capabilities ↓
              </a>
            </div>
          ) : (
            <p className="text-xs text-brand-ink-soft">
              After the App ID, private key, and Installation ID are stored, opt in below via the{' '}
              <code className="font-mono">PlatformCapabilitiesCard</code> fleet PR flow.
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
