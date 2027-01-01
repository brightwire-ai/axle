'use client';

import { useEffect, useState } from 'react';
import { HaaAccessTile } from '@/components/haa-access-tile';
import { IntegrationCredentials } from '@/components/integration-credentials';
import { MercuryTile } from '@/components/mercury-tile';
import { MicrosoftPermissionsTile } from '@/components/microsoft-permissions-tile';
import { OutlookAgentMailboxTile } from '@/components/outlook-agent-mailbox-tile';
import { RemoteMcpTile } from '@/components/remote-mcp-tile';
import { Notice } from '@/components/shared/pulse-ui';
import { StatusBadge } from '@/components/status-badge';
import type { TeamsPackageMeta, TeamsPackageNotConfiguredReason } from '@/lib/control-api-types';
import {
  CREDENTIALS_VIEWER_NOTICE,
  type CredentialGate,
} from '@/lib/integrations/credential-catalog';
import { MICROSOFT_PERMISSIONS_URL } from '@/lib/integrations/microsoft-permissions';
import { type TeamsPackageTarget, teamsMetaUrl } from '@/lib/integrations/teams-targets';

/**
 * Admin "Integrations" tab (docs/plan/pulse-teams-package-plan.md 2.3, TP04).
 * Microsoft Teams downloads this workspace's Teams app package from
 * /api/admin/integrations/teams/package (built by the hub from git). In hub
 * mode (#2505), `teamsTargets` lists one Teams tile for the hub and one per
 * active spoke on the hub's roster. "Use your own credentials"
 * (components/integration-credentials.tsx, Casey 2026-10-09) lets a spoke
 * admin enter integration credentials, write-only, as themself.
 */

export const TEAMS_PACKAGE_URL = '/api/admin/integrations/teams/package';

const REASON_TEXT: Record<TeamsPackageNotConfiguredReason, string> = {
  no_fleet_file: 'Microsoft Teams has not been set up for this workspace yet.',
  no_app_id: 'The Teams app has not been registered for this workspace yet.',
  teams_disabled: 'Microsoft Teams is turned off for this workspace.',
};

export function notConfiguredText(reason: TeamsPackageNotConfiguredReason | null): string {
  return (reason && REASON_TEXT[reason]) || 'Microsoft Teams is not set up for this workspace yet.';
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function TeamsPackageCard({
  isAdmin,
  controlApiConfigured,
  packageUrl,
  targetLabel,
  targetSlug,
  targetKind,
  spoke = false,
}: {
  isAdmin: boolean;
  controlApiConfigured: boolean;
  packageUrl: string;
  targetLabel?: string;
  targetSlug?: string;
  targetKind?: 'hub' | 'spoke';
  spoke?: boolean;
}) {
  const [pkg, setPkg] = useState<TeamsPackageMeta | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadMsg, setDownloadMsg] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState(false);

  useEffect(() => {
    if (!controlApiConfigured) return;
    let cancelled = false;

    fetch(teamsMetaUrl(packageUrl), { cache: 'no-store' })
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as {
          package?: TeamsPackageMeta | null;
          error?: string;
          message?: string;
        };
        if (!res.ok) {
          const code =
            res.status === 409
              ? 'version_bump_required'
              : typeof body?.error === 'string'
                ? body.error
                : null;
          const msg = errorText(res.status, body);
          if (!cancelled) {
            setPkg(null);
            setErrorCode(code);
            setError(msg);
          }
          return;
        }
        if (!cancelled) {
          setErrorCode(null);
          setError(null);
          setPkg(body.package ?? null);
        }
      })
      .catch((e) => {
        if (!cancelled) {
          setPkg(null);
          setErrorCode(null);
          setError(e instanceof Error ? e.message : 'Could not load the Teams status');
        }
      });

    return () => {
      cancelled = true;
    };
  }, [controlApiConfigured, packageUrl]);

  async function download() {
    setDownloading(true);
    setDownloadMsg(null);
    setDownloadError(false);
    try {
      const res = await fetch(packageUrl, { cache: 'no-store' });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
        const code = typeof body?.error === 'string' ? body.error : null;
        if (res.status === 409 || code === 'version_bump_required') {
          setErrorCode('version_bump_required');
        }
        throw new Error(errorText(res.status, body));
      }
      const blob = await res.blob();
      const fallbackName = pkg?.configured ? pkg.filename : 'teams-app.zip';
      const name =
        /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ??
        fallbackName;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1_000);
      setErrorCode(null);
      setDownloadError(false);
      setDownloadMsg(`Downloaded ${name}.`);
    } catch (e) {
      setDownloadError(true);
      setDownloadMsg(e instanceof Error ? e.message : 'Download failed');
    } finally {
      setDownloading(false);
    }
  }

  return (
    <TeamsTile
      pkg={pkg}
      error={controlApiConfigured ? error : 'Unavailable: this Pulse is not connected to the hub.'}
      errorCode={controlApiConfigured ? errorCode : null}
      loading={controlApiConfigured && !pkg && !error}
      isAdmin={isAdmin}
      downloading={downloading}
      downloadMsg={downloadMsg}
      downloadError={downloadError}
      onDownload={download}
      targetLabel={targetLabel}
      targetSlug={targetSlug}
      targetKind={targetKind}
      spoke={spoke}
    />
  );
}

export function IntegrationsPanel({
  isAdmin,
  controlApiConfigured,
  credentialGate,
  packageUrl = TEAMS_PACKAGE_URL,
  permissionsUrl = MICROSOFT_PERMISSIONS_URL,
  haaAccessUrl,
  teamsTargets,
  rosterError,
  showMercury = false,
  showRemoteMcp = showMercury,
  showOutlookAgentMailbox = showMercury,
  spoke = false,
}: {
  isAdmin: boolean;
  controlApiConfigured: boolean;
  credentialGate?: CredentialGate;
  packageUrl?: string;
  permissionsUrl?: string;
  /** Hub Admin only. Spoke Integrations leaves this unset. */
  haaAccessUrl?: string;
  /** Hub Admin (#2505): one Teams tile for the hub and one per active spoke on the hub's roster. */
  teamsTargets?: TeamsPackageTarget[];
  /** Non-blocking notice when the hub roster could not be loaded (spoke tiles omitted). */
  rosterError?: string | null;
  /** Spoke Integrations. Hub Admin leaves this off; Mercury is a spoke credential. */
  showMercury?: boolean;
  /** Spoke Integrations Remote MCP tile (PRD remote-mcp-integrations, U5). */
  showRemoteMcp?: boolean;
  /** Spoke Integrations Outlook agent email setup tile (brightwire-ai/axle#345). */
  showOutlookAgentMailbox?: boolean;
  /** Spoke Admin opts into 44 px touch targets, stacking cards, and shared plain notices without altering Hub Admin. */
  spoke?: boolean;
}) {
  const gate = credentialGate ?? { enabled: false, reason: CREDENTIALS_VIEWER_NOTICE };
  const hasTargets = Array.isArray(teamsTargets) && teamsTargets.length > 0;
  return (
    <div className="space-y-4">
      {rosterError ? (
        <p
          role="alert"
          className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900"
        >
          Could not list spoke Teams packages: {rosterError}
        </p>
      ) : null}
      <div className="grid gap-4 lg:grid-cols-2">
        {showMercury ? (
          <MercuryTile isAdmin={isAdmin} gate={gate} controlApiConfigured={controlApiConfigured} />
        ) : null}
        {hasTargets ? (
          teamsTargets.map((target) => (
            <TeamsPackageCard
              key={`${target.slug}:${target.packageUrl}`}
              isAdmin={isAdmin}
              controlApiConfigured={controlApiConfigured}
              packageUrl={target.packageUrl}
              targetLabel={target.label}
              targetSlug={target.slug}
              targetKind={target.kind}
            />
          ))
        ) : (
          <TeamsPackageCard
            key={packageUrl}
            isAdmin={isAdmin}
            controlApiConfigured={controlApiConfigured}
            packageUrl={packageUrl}
            spoke={spoke}
          />
        )}
        <IntegrationCredentials gate={gate} spoke={spoke} />
        <MicrosoftPermissionsTile
          isAdmin={isAdmin}
          controlApiConfigured={controlApiConfigured}
          permissionsUrl={permissionsUrl}
          spoke={spoke}
        />
        {showOutlookAgentMailbox ? (
          <OutlookAgentMailboxTile
            isAdmin={isAdmin}
            controlApiConfigured={controlApiConfigured}
            spoke={spoke}
          />
        ) : null}
        {haaAccessUrl ? (
          <HaaAccessTile
            isAdmin={isAdmin}
            controlApiConfigured={controlApiConfigured}
            accessUrl={haaAccessUrl}
          />
        ) : null}
        {showRemoteMcp ? (
          <RemoteMcpTile isAdmin={isAdmin} controlApiConfigured={controlApiConfigured} />
        ) : null}
      </div>
    </div>
  );
}

function errorText(status: number, body: { error?: string; message?: string }): string {
  if (status === 401) return 'Session expired: sign in again';
  if (status === 403) return body?.message || 'Only pulse-admin users can download the Teams app.';
  if (status === 409) {
    return (
      body?.message ||
      'The Teams app changed but its version number did not. Raise the version in fleet before downloading this package.'
    );
  }
  return body?.message || body?.error || `HTTP ${status}`;
}

export interface TeamsTileProps {
  pkg: TeamsPackageMeta | null;
  error: string | null;
  errorCode?: string | null;
  loading: boolean;
  isAdmin: boolean;
  downloading?: boolean;
  downloadMsg?: string | null;
  downloadError?: boolean;
  onDownload?: () => void;
  targetLabel?: string;
  targetSlug?: string;
  targetKind?: 'hub' | 'spoke';
  spoke?: boolean;
}

/** Pure presentation, rendered in tests with renderToStaticMarkup. */
export function TeamsTile({
  pkg,
  error,
  errorCode,
  loading,
  isAdmin,
  downloading,
  downloadMsg,
  downloadError,
  onDownload,
  targetLabel,
  targetSlug,
  targetKind,
  spoke = false,
}: TeamsTileProps) {
  const configured = pkg?.configured === true ? pkg : null;
  const appName = configured?.appName ?? 'the app';
  const showSlugSub =
    Boolean(targetSlug && targetLabel) && targetLabel?.toLowerCase() !== targetSlug?.toLowerCase();
  const isVersionBump = errorCode === 'version_bump_required';
  return (
    <section
      data-integration="teams"
      data-teams-slug={targetSlug}
      data-teams-kind={targetKind}
      className="rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-5 shadow-[var(--shadow-brand-sm)]"
    >
      <div className="mb-3 flex items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-base font-bold text-brand-purple">
            <span className="material-symbol text-lg">groups</span>
            {targetLabel ? `Microsoft Teams · ${targetLabel}` : 'Microsoft Teams'}
          </h2>
          {showSlugSub ? (
            <p className="mt-0.5 font-mono text-xs text-brand-muted">{targetSlug}</p>
          ) : null}
        </div>
        {isVersionBump ? (
          <StatusBadge status="degraded" label="version bump required" />
        ) : pkg ? (
          <StatusBadge
            status={configured && configured.channelReady !== false ? 'healthy' : 'unknown'}
            label={
              configured && configured.channelReady !== false
                ? 'configured'
                : configured
                  ? 'channel off'
                  : 'not configured'
            }
          />
        ) : null}
      </div>

      {error ? (
        spoke ? (
          <Notice role="alert" tone={isVersionBump ? 'warn' : 'error'} notice={error} />
        ) : (
          <p
            role="alert"
            className={
              isVersionBump
                ? 'rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900'
                : 'text-sm text-red-700'
            }
          >
            {error}
          </p>
        )
      ) : loading ? (
        <p className="text-sm text-brand-muted">Loading…</p>
      ) : !configured ? (
        spoke ? (
          <Notice>{notConfiguredText(pkg && !pkg.configured ? pkg.reason : null)}</Notice>
        ) : (
          <p className="text-sm text-brand-ink-soft">
            {notConfiguredText(pkg && !pkg.configured ? pkg.reason : null)}
          </p>
        )
      ) : (
        <div className="space-y-4 text-sm">
          <p className="text-brand-ink-soft">
            <span className="font-semibold text-brand-ink">{configured.appName}</span>
            <br />
            Package version <span className="font-mono">{configured.version}</span> · from fleet
            commit{' '}
            <code className="font-mono" title={configured.sourceSha}>
              {shortSha(configured.sourceSha)}
            </code>
          </p>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <button
              type="button"
              onClick={onDownload}
              disabled={!isAdmin || downloading}
              className={
                spoke
                  ? 'touch-target inline-flex items-center gap-2 self-start rounded-full bg-brand-purple px-5 py-2 text-sm font-semibold text-brand-surface disabled:opacity-50'
                  : 'inline-flex items-center gap-2 self-start rounded-full bg-brand-purple px-5 py-2 text-sm font-semibold text-brand-surface disabled:opacity-50'
              }
            >
              <span className="material-symbol text-lg">download</span>
              {downloading ? 'Downloading…' : 'Download'}
            </button>
            {!isAdmin && (
              <span className="text-xs text-brand-muted">
                Only pulse-admin users can download the app.
              </span>
            )}
            {downloadMsg && !downloadError && (
              <span role="status" className="text-xs text-brand-ink-soft">
                {downloadMsg}
              </span>
            )}
          </div>

          {downloadMsg && downloadError ? (
            spoke ? (
              <Notice role="alert" tone={isVersionBump ? 'warn' : 'error'} notice={downloadMsg} />
            ) : (
              <p
                role="alert"
                className={
                  isVersionBump
                    ? 'rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900'
                    : 'text-xs text-red-700'
                }
              >
                {downloadMsg}
              </p>
            )
          ) : null}

          {configured.channelReady === false && configured.channelNotice ? (
            <p className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-amber-800">
              {configured.channelNotice}
            </p>
          ) : null}

          <p className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-amber-800">
            Always download from here. Uploading an older zip downgrades the app.
          </p>

          <div>
            <h3 className="mb-1 text-xs font-bold uppercase tracking-wide text-brand-muted">
              Install or update
            </h3>
            <ol className="list-decimal space-y-1 pl-5 text-brand-ink">
              <li>
                In the Teams admin center, go to Manage apps → {appName} → Update, and upload this
                zip. Check that the version shown is{' '}
                <span className="font-mono">{configured.version}</span>.
              </li>
              <li>
                After an update, remove and re-add the app in each team that uses it, so its
                permissions are granted again.
              </li>
              <li>
                In each private channel: ⋯ → Manage channel → Apps → Add → {appName}, then @mention
                it once.
              </li>
            </ol>
          </div>
        </div>
      )}
    </section>
  );
}
