/**
 * Client-safe types and strict URL validators for the Hub Pulse deployment GitHub App
 * onboarding and drift card (/admin/github, #1875).
 * Never imports server/token modules so `'use client'` components stay clean.
 */

export type DeploymentAppStep = 'not-started' | 'app-created' | 'installed' | 'ready' | 'drift';

export const GITHUB_ORG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
export const GITHUB_REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_.-]+$/;
export const DEPLOYMENT_APP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 -]{0,33}$/;

export interface DeploymentAppSecretStatus {
  logicalName: string;
  keyVaultName: string;
  present: boolean;
  updatedAt: string | null;
}

export interface DeploymentAppDrift {
  checked: boolean;
  reason?: string;
  ok: boolean | null;
  appId?: string;
  appSlug?: string | null;
  installationId?: string;
  repositorySelection?: string | null;
  suspended?: boolean;
  expectedRepos?: string[];
  actualRepos?: string[];
  missingRepos?: string[];
  extraRepos?: string[];
  missingPermissions?: Record<string, string>;
  insufficientPermissions?: Record<string, { required: string; granted: string }>;
  forbiddenPermissions?: Record<string, string>;
  excessPermissions?: Record<string, string>;
  errors: string[];
  fixUrls?: {
    installationSettings?: string | null;
    permissionsSettings?: string | null;
  };
}

export interface DeploymentAppContractEntry {
  vault: string;
  secretPrefix: string;
  repositorySelection: string;
  scope: string;
  requiredPermissions: Record<string, string>;
  optionalPermissions: Record<string, string>;
  forbiddenPermissions: string[];
}

export interface DeploymentAppStatus {
  enabled: boolean;
  secretsConfigured: boolean;
  org: string;
  fleetRepo: string;
  expectedRepos: string[];
  contract: {
    schemaVersion: string;
    argocd: DeploymentAppContractEntry;
    controlApi: DeploymentAppContractEntry;
  };
  step: DeploymentAppStep;
  pending?: {
    appId: string;
    appSlug: string;
    org: string;
    htmlUrl: string;
    installUrl: string;
    permissionsUrl: string;
    expiresAt: string;
  } | null;
  secrets: {
    appId: DeploymentAppSecretStatus;
    privateKey: DeploymentAppSecretStatus;
    installId: DeploymentAppSecretStatus;
    clientId: DeploymentAppSecretStatus;
    webhookSecret: DeploymentAppSecretStatus;
  };
  app: {
    id: string | null;
    slug: string | null;
    htmlUrl: string | null;
    installUrl: string | null;
    permissionsUrl: string | null;
    installationSettingsUrl: string | null;
    installationId: string | null;
  };
  drift: DeploymentAppDrift;
  tokenPolicy: {
    model: string;
    writerApp: string;
    readerApp: string;
    consumers: Array<{ component: string; scope: string; credential: string }>;
  };
  recentMints: Array<{
    at: string | null;
    event: string;
    actor: string;
    subject: string;
  }>;
  cliFallback: {
    checkCommand: string;
    ghApiCommand: string;
  };
  enterpriseManifest: Record<string, unknown>;
}

export interface DeploymentAppInitiateResponse {
  actionUrl: string;
  manifest: string;
  redirectUrl: string;
  org: string;
}

export interface DeploymentAppConvertResult {
  appId: string;
  appSlug: string;
  htmlUrl: string;
  installUrl: string;
  permissionsUrl: string;
  secretsWritten: string[];
  staged?: boolean;
}

export interface DeploymentAppDiscoverResult {
  appId: string;
  appSlug: string | null;
  installationId: string;
  repositorySelection: string | null;
  repositories: string[];
  secretsWritten: string[];
  drift: DeploymentAppDrift;
}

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

export function safeGithubAppUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.hostname !== 'github.com') return null;
    if (!/^\/apps\/[A-Za-z0-9-]+(?:\/installations\/new)?$/.test(u.pathname)) return null;
    return u.toString();
  } catch {
    return null;
  }
}

export function safeGithubOrgSettingsUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.hostname !== 'github.com') return null;
    if (
      !/^\/organizations\/[A-Za-z0-9-]+\/settings\/(?:installations\/[1-9][0-9]*|apps\/[A-Za-z0-9-]+\/permissions)$/.test(
        u.pathname,
      )
    ) {
      return null;
    }
    return u.toString();
  } catch {
    return null;
  }
}
