import {
  HUMAN_REQUIRED,
  type HubClientOptions,
  type HubWriteOptions,
  hubClient,
  hubWrite,
} from './control-api';

/**
 * Hub Pulse server client for fail-closed testbed verification leases (#2529).
 * Hub-realm hub-admin human token only — never uses the Pulse service token.
 */

export const TESTBED_LEASE_ID_RE = /^[0-9a-f-]{8,64}$/i;

export interface TestbedLeaseRow {
  id: string;
  hubSlug: string;
  mode: 'shared' | 'exclusive';
  holderId: string;
  holderLabel: string;
  reason: string;
  acquiredAt: string | null;
  renewedAt: string | null;
  expiresAt: string | null;
  remainingSeconds: number;
}

export interface TestbedLeaseStatus {
  enabled: boolean;
  deploymentTier: 'production' | 'testbed';
  active: boolean;
  mode: 'shared' | 'exclusive' | null;
  leases: TestbedLeaseRow[];
}

export type TestbedLeasesResult =
  | { ok: true; data: TestbedLeaseStatus }
  | { ok: false; status: number; notice: string };

export type TestbedLeaseReleaseResult =
  | { ok: true; data: { released: boolean; forced: boolean; activeCount: number } }
  | { ok: false; status: number; notice: string };

export function normalizeTestbedLeaseRow(raw: unknown): TestbedLeaseRow | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !r.id) return null;
  if (r.mode !== 'shared' && r.mode !== 'exclusive') return null;
  return {
    id: r.id,
    hubSlug: typeof r.hubSlug === 'string' ? r.hubSlug : 'hub',
    mode: r.mode,
    holderId: typeof r.holderId === 'string' ? r.holderId : '',
    holderLabel: typeof r.holderLabel === 'string' ? r.holderLabel : '',
    reason: typeof r.reason === 'string' ? r.reason : '',
    acquiredAt: typeof r.acquiredAt === 'string' ? r.acquiredAt : null,
    renewedAt: typeof r.renewedAt === 'string' ? r.renewedAt : null,
    expiresAt: typeof r.expiresAt === 'string' ? r.expiresAt : null,
    remainingSeconds:
      typeof r.remainingSeconds === 'number' && Number.isFinite(r.remainingSeconds)
        ? Math.max(0, Math.floor(r.remainingSeconds))
        : 0,
  };
}

export function normalizeTestbedLeaseStatus(raw: unknown): TestbedLeaseStatus | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const leases = Array.isArray(r.leases)
    ? r.leases.map(normalizeTestbedLeaseRow).filter((x): x is TestbedLeaseRow => x !== null)
    : [];
  const mode = r.mode === 'shared' || r.mode === 'exclusive' ? r.mode : null;
  return {
    enabled: r.enabled === true,
    deploymentTier: r.deploymentTier === 'testbed' ? 'testbed' : 'production',
    active: r.active === true || leases.length > 0,
    mode,
    leases,
  };
}

const DISABLED_STATUS: TestbedLeaseStatus = {
  enabled: false,
  deploymentTier: 'production',
  active: false,
  mode: null,
  leases: [],
};

export async function loadTestbedLeases(opts: HubClientOptions): Promise<TestbedLeasesResult> {
  if (!opts.humanToken) return { ok: false, status: 401, notice: HUMAN_REQUIRED };
  const r = await hubClient({ ...opts, token: '' }).read<unknown>('/api/testbed/leases', {
    scope: 'testbed-leases',
  });
  if (!r.ok) {
    // Production hubs and disabled testbeds return 403/404; degrade cleanly without noisy errors.
    if (r.status === 403 || r.status === 404) {
      return { ok: true, data: DISABLED_STATUS };
    }
    return r;
  }
  const normalized = normalizeTestbedLeaseStatus(r.data);
  if (!normalized) {
    return {
      ok: false,
      status: 502,
      notice: 'Not available: the Control API returned an unexpected testbed lease payload.',
    };
  }
  return { ok: true, data: normalized };
}

export async function forceReleaseTestbedLease(
  opts: HubWriteOptions,
  id: string,
  reason = '',
): Promise<TestbedLeaseReleaseResult> {
  if (!opts.humanToken) return { ok: false, status: 401, notice: HUMAN_REQUIRED };
  const cleanId = id.trim();
  if (!TESTBED_LEASE_ID_RE.test(cleanId)) {
    return { ok: false, status: 400, notice: 'Invalid testbed lease id.' };
  }
  const qs = new URLSearchParams({ force: 'true' });
  const cleanReason = reason.trim();
  if (cleanReason) qs.set('reason', cleanReason.slice(0, 500));
  const r = await hubWrite<{ released?: boolean; forced?: boolean; activeCount?: number }>(
    { ...opts, method: 'DELETE' },
    `/api/testbed/leases/${encodeURIComponent(cleanId)}?${qs.toString()}`,
  );
  if (!r.ok) return r;
  return {
    ok: true,
    data: {
      released: r.data.released === true,
      forced: r.data.forced === true,
      activeCount: typeof r.data.activeCount === 'number' ? r.data.activeCount : 0,
    },
  };
}
