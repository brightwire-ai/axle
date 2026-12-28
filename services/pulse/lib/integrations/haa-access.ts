/**
 * Pulse Admin > Integrations > Hub Admin Assistant access (#2199).
 * Declared tiers versus live IAM, plus an add-only Cloud Shell script.
 * A secret-shaped string is rejected so it is never rendered.
 */

export const HAA_ACCESS_URL = '/api/hub/integrations/haa-access';

export type HaaGrantStatus = 'granted' | 'missing' | 'unknown' | 'needs-scope';
export type HaaLiveStatus = 'checked' | 'insufficient_privileges' | 'unavailable' | 'error';
export type HaaOverallStatus =
  | 'all granted'
  | 'missing grants'
  | 'review extra'
  | 'declared only'
  | 'not configured';

const SECRET_RE =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._~+/-]{12,}|ya29\.[A-Za-z0-9._-]{12,}|ghp_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}/;

export interface HaaGrant {
  id: string;
  tier: string;
  kind: string;
  role: string;
  scope: string;
  scopeResource: string;
  reason: string;
  status: HaaGrantStatus;
}

export interface HaaExtra {
  role: string;
  scope: string;
  conditional: boolean;
  reason: string;
}

export interface HaaChecklistItem {
  id: string;
  tier: string;
  surface: string;
  name: string;
  level: string;
  reason: string;
  steps: string[];
}

export interface HaaOffEntry {
  id: string;
  tier: string;
  kind: string;
  role: string;
  level: string;
  reason: string;
}

export interface HaaAccessView {
  configured: boolean;
  reason: string | null;
  templatePath: string;
  templateVersion: number;
  cloud: 'gcp' | 'azure';
  project: string;
  subscriptionId: string;
  tenantId: string;
  principal: string;
  principalKind: string;
  enabledTiers: string[];
  liveStatus: HaaLiveStatus;
  liveNotice: string;
  checkedAt: string;
  counts: {
    declared: number;
    granted: number;
    missing: number;
    unknown: number;
    extra: number;
    checklist: number;
    needsScope: number;
  };
  grants: HaaGrant[];
  extra: HaaExtra[];
  checklist: HaaChecklistItem[];
  off: HaaOffEntry[];
  scriptKind: '' | 'gcloud' | 'az';
  cloudShellScript: string;
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function clean(value: string): string | null {
  if (!value) return '';
  if (SECRET_RE.test(value)) return null;
  return value;
}

function grantStatus(value: unknown): HaaGrantStatus {
  if (value === 'granted' || value === 'missing' || value === 'needs-scope') return value;
  return 'unknown';
}

export function overallHaaStatus(data: HaaAccessView | null): HaaOverallStatus {
  if (!data?.configured) return 'not configured';
  if (data.liveStatus !== 'checked') return 'declared only';
  if (data.counts.missing > 0 || data.counts.needsScope > 0) return 'missing grants';
  if (data.counts.extra > 0) return 'review extra';
  return 'all granted';
}

export function readHaaAccessAnswer(raw: unknown): HaaAccessView | null {
  if (!raw || typeof raw !== 'object') return null;
  const body = raw as Record<string, unknown>;
  if (body.configured !== true) {
    return {
      configured: false,
      reason: str(body.reason) || 'not_configured',
      templatePath: str(body.templatePath),
      templateVersion: num(body.templateVersion),
      cloud: body.cloud === 'azure' ? 'azure' : 'gcp',
      project: '',
      subscriptionId: '',
      tenantId: '',
      principal: '',
      principalKind: '',
      enabledTiers: [],
      liveStatus: 'unavailable',
      liveNotice: '',
      checkedAt: '',
      counts: {
        declared: 0,
        granted: 0,
        missing: 0,
        unknown: 0,
        extra: 0,
        checklist: 0,
        needsScope: 0,
      },
      grants: [],
      extra: [],
      checklist: [],
      off: [],
      scriptKind: '',
      cloudShellScript: '',
    };
  }
  const script = clean(str(body.cloudShellScript));
  const notice = clean(str(body.liveNotice));
  if (script === null || notice === null) return null;
  const countsRaw = (body.counts || {}) as Record<string, unknown>;
  const grants: HaaGrant[] = [];
  for (const row of Array.isArray(body.grants) ? body.grants : []) {
    if (!row || typeof row !== 'object') return null;
    const item = row as Record<string, unknown>;
    const reason = clean(str(item.reason));
    const role = clean(str(item.role));
    if (reason === null || role === null || !str(item.id)) return null;
    grants.push({
      id: str(item.id),
      tier: str(item.tier),
      kind: str(item.kind),
      role,
      scope: str(item.scope),
      scopeResource: str(item.scopeResource),
      reason,
      status: grantStatus(item.status),
    });
  }
  const extra: HaaExtra[] = [];
  for (const row of Array.isArray(body.extra) ? body.extra : []) {
    if (!row || typeof row !== 'object') return null;
    const item = row as Record<string, unknown>;
    const role = clean(str(item.role));
    const reason = clean(str(item.reason));
    if (role === null || reason === null) return null;
    extra.push({
      role,
      scope: str(item.scope),
      conditional: item.conditional === true,
      reason,
    });
  }
  const checklist: HaaChecklistItem[] = [];
  for (const row of Array.isArray(body.checklist) ? body.checklist : []) {
    if (!row || typeof row !== 'object') return null;
    const item = row as Record<string, unknown>;
    const reason = clean(str(item.reason));
    if (reason === null || !str(item.id)) return null;
    const steps = Array.isArray(item.steps) ? item.steps.map((s) => str(s)).filter(Boolean) : [];
    if (steps.some((s) => clean(s) === null)) return null;
    checklist.push({
      id: str(item.id),
      tier: str(item.tier),
      surface: str(item.surface),
      name: str(item.name),
      level: str(item.level),
      reason,
      steps,
    });
  }
  const off: HaaOffEntry[] = [];
  for (const row of Array.isArray(body.off) ? body.off : []) {
    if (!row || typeof row !== 'object') continue;
    const item = row as Record<string, unknown>;
    const reason = clean(str(item.reason));
    if (reason === null) return null;
    off.push({
      id: str(item.id),
      tier: str(item.tier),
      kind: str(item.kind),
      role: str(item.role),
      level: str(item.level),
      reason,
    });
  }
  const cloud = body.cloud === 'azure' ? 'azure' : 'gcp';
  const scriptKind =
    body.scriptKind === 'gcloud' || body.scriptKind === 'az' ? body.scriptKind : '';
  return {
    configured: true,
    reason: null,
    templatePath: str(body.templatePath),
    templateVersion: num(body.templateVersion),
    cloud,
    project: str(body.project),
    subscriptionId: str(body.subscriptionId),
    tenantId: str(body.tenantId),
    principal: str(body.principal),
    principalKind: str(body.principalKind),
    enabledTiers: Array.isArray(body.enabledTiers)
      ? body.enabledTiers.map((t) => str(t)).filter(Boolean)
      : [],
    liveStatus:
      body.liveStatus === 'checked' ||
      body.liveStatus === 'insufficient_privileges' ||
      body.liveStatus === 'error'
        ? body.liveStatus
        : 'unavailable',
    liveNotice: notice,
    checkedAt: str(body.checkedAt),
    counts: {
      declared: num(countsRaw.declared),
      granted: num(countsRaw.granted),
      missing: num(countsRaw.missing),
      unknown: num(countsRaw.unknown),
      extra: num(countsRaw.extra),
      checklist: num(countsRaw.checklist),
      needsScope: num(countsRaw.needsScope),
    },
    grants,
    extra,
    checklist,
    off,
    scriptKind,
    cloudShellScript: script,
  };
}
