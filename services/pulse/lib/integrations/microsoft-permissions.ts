/**
 * Pure contract types and normalization for Pulse Admin > Integrations > Microsoft permissions
 * (#1644, #1716). No secrets or bearer tokens are ever accepted or rendered.
 */

export const MICROSOFT_PERMISSIONS_URL = '/api/admin/integrations/microsoft-permissions';
export const HUB_MICROSOFT_PERMISSIONS_URL = '/api/hub/integrations/microsoft-permissions';

export type PermissionGrantStatus = 'granted' | 'missing' | 'unknown';
export type LiveCheckStatus = 'checked' | 'insufficient_privileges' | 'unavailable' | 'error';
export type AppPermissionState = 'ok' | 'missing' | 'extra' | 'unchecked' | 'follow_up_only';
export type OverallPermissionStatus =
  | 'all granted'
  | 'missing grants'
  | 'review extra'
  | 'declared only'
  | 'not configured';

export interface GraphPermissionEntry {
  name: string;
  id: string;
  type: 'application' | 'delegated';
  purpose: string;
  scope: string;
  operatorRole: string;
  status: PermissionGrantStatus;
}

export interface GraphExtraGrant {
  type: 'application' | 'delegated';
  name: string;
  id?: string;
  consentType?: string;
  resourceId?: string | null;
  reason: string;
}

export interface GraphFollowUp {
  kind: string;
  name: string;
  purpose: string;
  operatorRole: string;
  scope: string;
  action: string;
}

export interface GraphPermissionApp {
  key: string;
  tenant: string | null;
  displayName: string;
  appId: string;
  servicePrincipalObjectId: string;
  status: AppPermissionState;
  counts: {
    declared: number;
    granted: number;
    missing: number;
    extra: number;
    followUps: number;
  };
  applicationRoles: GraphPermissionEntry[];
  delegatedScopes: GraphPermissionEntry[];
  extra: GraphExtraGrant[];
  followUps: GraphFollowUp[];
  cloudShellScript: string;
}

export interface MicrosoftPermissionsView {
  configured: boolean;
  reason: string | null;
  scope: 'hub' | 'spoke';
  sourcePath: string | null;
  sourceSha: string | null;
  liveStatus: LiveCheckStatus;
  liveNotice: string | null;
  checkedAt: string | null;
  tenantId: string | null;
  adminConsentEnabled: boolean;
  requiredOperatorRole: string;
  terraformOwnershipNotice: string | null;
  totals: {
    apps: number;
    declared: number;
    granted: number;
    missing: number;
    extra: number;
    followUps: number;
  };
  apps: GraphPermissionApp[];
  cloudShellScript: string;
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function readEntry(
  raw: unknown,
  fallbackType: 'application' | 'delegated',
): GraphPermissionEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const name = str(r.name);
  if (!name) return null;
  const status = r.status === 'granted' || r.status === 'missing' ? r.status : 'unknown';
  return {
    name,
    id: str(r.id),
    type:
      r.type === 'delegated'
        ? 'delegated'
        : r.type === 'application'
          ? 'application'
          : fallbackType,
    purpose: str(r.purpose),
    scope: str(r.scope),
    operatorRole: str(r.operatorRole),
    status,
  };
}

function readExtra(raw: unknown): GraphExtraGrant | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const name = str(r.name);
  if (!name) return null;
  return {
    type: r.type === 'delegated' ? 'delegated' : 'application',
    name,
    id: str(r.id) || undefined,
    consentType: str(r.consentType) || undefined,
    resourceId: typeof r.resourceId === 'string' ? r.resourceId : null,
    reason: str(r.reason),
  };
}

function readFollowUp(raw: unknown): GraphFollowUp | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const name = str(r.name);
  if (!name) return null;
  return {
    kind: str(r.kind) || 'follow-up',
    name,
    purpose: str(r.purpose),
    operatorRole: str(r.operatorRole),
    scope: str(r.scope),
    action: str(r.action),
  };
}

function readApp(raw: unknown): GraphPermissionApp | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const key = str(r.key);
  if (!key) return null;
  const applicationRoles = (Array.isArray(r.applicationRoles) ? r.applicationRoles : [])
    .map((x) => readEntry(x, 'application'))
    .filter((x): x is GraphPermissionEntry => x !== null);
  const delegatedScopes = (Array.isArray(r.delegatedScopes) ? r.delegatedScopes : [])
    .map((x) => readEntry(x, 'delegated'))
    .filter((x): x is GraphPermissionEntry => x !== null);
  const extra = (Array.isArray(r.extra) ? r.extra : [])
    .map(readExtra)
    .filter((x): x is GraphExtraGrant => x !== null);
  const followUps = (Array.isArray(r.followUps) ? r.followUps : [])
    .map(readFollowUp)
    .filter((x): x is GraphFollowUp => x !== null);
  const countsObj = (r.counts && typeof r.counts === 'object' ? r.counts : {}) as Record<
    string,
    unknown
  >;
  const validStates: AppPermissionState[] = [
    'ok',
    'missing',
    'extra',
    'unchecked',
    'follow_up_only',
  ];
  const status = validStates.includes(r.status as AppPermissionState)
    ? (r.status as AppPermissionState)
    : 'unchecked';
  return {
    key,
    tenant: str(r.tenant) || null,
    displayName: str(r.displayName) || key,
    appId: str(r.appId),
    servicePrincipalObjectId: str(r.servicePrincipalObjectId),
    status,
    counts: {
      declared: num(countsObj.declared),
      granted: num(countsObj.granted),
      missing: num(countsObj.missing),
      extra: num(countsObj.extra),
      followUps: num(countsObj.followUps),
    },
    applicationRoles,
    delegatedScopes,
    extra,
    followUps,
    cloudShellScript: typeof r.cloudShellScript === 'string' ? r.cloudShellScript : '',
  };
}

export function readMicrosoftPermissionsAnswer(raw: unknown): MicrosoftPermissionsView | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.configured !== 'boolean') return null;
  const apps = (Array.isArray(r.apps) ? r.apps : [])
    .map(readApp)
    .filter((x): x is GraphPermissionApp => x !== null);
  const totalsObj = (r.totals && typeof r.totals === 'object' ? r.totals : {}) as Record<
    string,
    unknown
  >;
  const liveStatuses: LiveCheckStatus[] = [
    'checked',
    'insufficient_privileges',
    'unavailable',
    'error',
  ];
  const liveStatus = liveStatuses.includes(r.liveStatus as LiveCheckStatus)
    ? (r.liveStatus as LiveCheckStatus)
    : 'unavailable';
  return {
    configured: r.configured,
    reason: str(r.reason) || null,
    scope: r.scope === 'hub' ? 'hub' : 'spoke',
    sourcePath: str(r.sourcePath) || null,
    sourceSha: str(r.sourceSha) || null,
    liveStatus,
    liveNotice: str(r.liveNotice) || null,
    checkedAt: str(r.checkedAt) || null,
    tenantId: str(r.tenantId) || null,
    adminConsentEnabled: r.adminConsentEnabled === true,
    requiredOperatorRole:
      str(r.requiredOperatorRole) || 'Privileged Role Administrator or Global Administrator',
    terraformOwnershipNotice: str(r.terraformOwnershipNotice) || null,
    totals: {
      apps: num(totalsObj.apps) || apps.length,
      declared: num(totalsObj.declared),
      granted: num(totalsObj.granted),
      missing: num(totalsObj.missing),
      extra: num(totalsObj.extra),
      followUps: num(totalsObj.followUps),
    },
    apps,
    cloudShellScript: typeof r.cloudShellScript === 'string' ? r.cloudShellScript : '',
  };
}

export function overallPermissionStatus(
  view: MicrosoftPermissionsView | null,
): OverallPermissionStatus {
  if (!view?.configured) return 'not configured';
  if (view.liveStatus !== 'checked') return 'declared only';
  if (view.totals.missing > 0) return 'missing grants';
  if (view.totals.extra > 0) return 'review extra';
  return 'all granted';
}
