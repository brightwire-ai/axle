/**
 * Shared client-safe types and validators for the HubPulse Azure publish-runner
 * GitHub App Manifest wizard (/admin/github, #2607).
 * Never imports server/token modules so `'use client'` components stay clean.
 */

export type PublishRunnerAppScope = 'repo' | 'org';

export type PublishRunnerWizardStep = 'not-started' | 'app-created' | 'installed' | 'ready';

export const GITHUB_ORG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
export const PUBLISH_RUNNER_APP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 -]{0,33}$/;

export interface PublishRunnerSecretStatus {
  logicalName: string;
  keyVaultName: string;
  present: boolean;
  updatedAt: string | null;
}

export interface PublishRunnerAppStatus {
  cloudProvider: string;
  secretsConfigured: boolean;
  fleetConfigured: boolean;
  configuredPublishRunner: string;
  defaultOrg: string;
  step: PublishRunnerWizardStep;
  secrets: {
    appId: PublishRunnerSecretStatus;
    privateKey: PublishRunnerSecretStatus;
    installId: PublishRunnerSecretStatus;
  };
  app: {
    id: string | null;
    slug: string | null;
    htmlUrl: string | null;
    installUrl: string | null;
    installationId: string | null;
  };
}

export interface PublishRunnerInitiateResponse {
  actionUrl: string;
  manifest: string;
  redirectUrl: string;
  org: string;
  scope: PublishRunnerAppScope;
}

export interface PublishRunnerConvertResult {
  appId: string;
  appSlug: string;
  htmlUrl: string;
  installUrl: string;
  secretsWritten: string[];
}

export interface PublishRunnerDiscoverResult {
  appId: string;
  appSlug: string | null;
  installationId: string;
  accountLogin: string | null;
  repositorySelection: string | null;
  secretsWritten: string[];
}

/** Strict allowlist for GitHub App Manifest form POST target. */
export function safeGithubManifestActionUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.hostname !== 'github.com') return null;
    if (!/^\/organizations\/[A-Za-z0-9-]+\/settings\/apps\/new$/.test(u.pathname)) return null;
    if (!u.searchParams.get('state')) return null;
    return u.toString();
  } catch {
    return null;
  }
}

/** Strict allowlist for GitHub App installation links. */
export function safeGithubAppInstallUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.hostname !== 'github.com') return null;
    if (!/^\/apps\/[A-Za-z0-9-]+\/installations\/new$/.test(u.pathname)) return null;
    return u.toString();
  } catch {
    return null;
  }
}

/** Strict allowlist for GitHub App page links. */
export function safeGithubAppHtmlUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.hostname !== 'github.com') return null;
    if (!/^\/apps\/[A-Za-z0-9-]+$/.test(u.pathname)) return null;
    return u.toString();
  } catch {
    return null;
  }
}
