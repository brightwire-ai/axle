import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PulseUser } from '@/lib/auth-types';
import {
  checkDatasetAudience,
  DATASET_AUDIENCE_FORBIDDEN_CODE,
  isAudienceRestricted,
  isDatasetPubliclyReadable,
  normalizeGroupName,
  normalizeRoleName,
} from '@/lib/datasets/audience';
import type { DatasetManifest } from '@/lib/datasets/manifest';

const mocks = vi.hoisted(() => ({
  manifests: {} as Record<string, DatasetManifest>,
  runStructuredQuery: vi.fn(async () => [{ metric: 42 }]),
}));

vi.mock('@/lib/datasets/resolve', () => ({
  getDatasetManifest: async (name: string) => mocks.manifests[name] ?? null,
  getDatasetSource: async () => ({
    sourceUrl: 'gs://test-datasets/datasets/x/v1.parquet',
    accessToken: 'tok',
  }),
}));

vi.mock('@/lib/datasets/duck', async (orig) => {
  const actual = await orig<typeof import('@/lib/datasets/duck')>();
  return { ...actual, runStructuredQuery: mocks.runStructuredQuery };
});

import { resolveDocumentData } from '@/lib/dashboards/v2/resolve';
import type { DashboardDocV2 } from '@/lib/dashboards/v2/types';
import { runNamedDatasetQuery } from '@/lib/datasets/run-structured-query';

const BASE_MANIFEST: DatasetManifest = {
  schema: 'pulse.dataset.v1',
  name: 'payroll-summary',
  title: 'Payroll Summary',
  format: 'parquet',
  latestVersion: 'v1',
  columns: [{ name: 'metric', type: 'double' }],
  publicSafe: false,
};

beforeEach(() => {
  mocks.manifests = {};
  mocks.runStructuredQuery.mockClear();
});

describe('normalizeGroupName & normalizeRoleName', () => {
  it('normalizes group paths, whitespace, and case', () => {
    expect(normalizeGroupName('managers')).toBe('managers');
    expect(normalizeGroupName('Managers')).toBe('managers');
    expect(normalizeGroupName('/Managers')).toBe('managers');
    expect(normalizeGroupName('/org/team/Managers/')).toBe('managers');
    expect(normalizeGroupName('  /spokes/acme/Finance Team  ')).toBe('finance team');
    expect(normalizeGroupName('')).toBeNull();
    expect(normalizeGroupName('   ')).toBeNull();
    expect(normalizeGroupName('/')).toBeNull();
    expect(normalizeGroupName('///')).toBeNull();
    expect(normalizeGroupName(null)).toBeNull();
  });

  it('normalizes role whitespace and case', () => {
    expect(normalizeRoleName('Spoke-Admin')).toBe('spoke-admin');
    expect(normalizeRoleName('  pulse-admin  ')).toBe('pulse-admin');
    expect(normalizeRoleName('   ')).toBeNull();
    expect(normalizeRoleName(123)).toBeNull();
  });
});

describe('isAudienceRestricted & isDatasetPubliclyReadable', () => {
  it('treats omitted and all_signed_in as unrestricted and everything else as restricted (fail closed)', () => {
    expect(isAudienceRestricted(undefined)).toBe(false);
    expect(isAudienceRestricted({ scope: 'all_signed_in' })).toBe(false);
    expect(isAudienceRestricted({ scope: 'groups', groups: ['managers'] })).toBe(true);
    expect(isAudienceRestricted({ scope: 'unknown' })).toBe(true);
    expect(isAudienceRestricted(null)).toBe(true);
    expect(isAudienceRestricted('all_signed_in')).toBe(true);
    expect(isAudienceRestricted([])).toBe(true);
  });

  it('allows public reading ONLY when publicSafe === true AND audience is unrestricted', () => {
    expect(isDatasetPubliclyReadable({ publicSafe: true })).toBe(true);
    expect(
      isDatasetPubliclyReadable({ publicSafe: true, audience: { scope: 'all_signed_in' } }),
    ).toBe(true);
    expect(isDatasetPubliclyReadable({ publicSafe: false })).toBe(false);
    expect(isDatasetPubliclyReadable({})).toBe(false);
    expect(isDatasetPubliclyReadable(null)).toBe(false);
    expect(
      isDatasetPubliclyReadable({
        publicSafe: true,
        audience: { scope: 'groups', groups: ['managers'] },
      }),
    ).toBe(false);
    expect(
      isDatasetPubliclyReadable({
        publicSafe: true,
        audience: { scope: 'unknown' } as never,
      }),
    ).toBe(false);
  });
});

describe('checkDatasetAudience', () => {
  const viewer: PulseUser = { id: 'u1', roles: ['pulse-viewer'], groups: ['engineering'] };
  const manager: PulseUser = { id: 'u2', roles: ['pulse-viewer'], groups: ['/org/Managers'] };
  const pulseAdmin: PulseUser = {
    id: 'u3',
    roles: ['pulse-admin', 'pulse-viewer'],
    groups: ['pulse-admins'],
  };
  const spokeAdmin: PulseUser = {
    id: 'u4',
    roles: ['spoke-admin', 'pulse-viewer'],
    groups: ['spoke-admins'],
  };
  const operator: PulseUser = {
    id: 'operator:hub@example.test',
    roles: ['pulse-viewer'],
    groups: ['managers'],
    operator: true,
  };
  const previewRenderer: PulseUser = {
    id: 'operator:render@example.test',
    roles: ['pulse-viewer'],
    groups: ['managers'],
    operator: true,
    viewerOnly: true,
    allowedPath: '/dashboards/preview',
  };

  it('denies unauthenticated callers even for unrestricted datasets', () => {
    expect(checkDatasetAudience({}, null)).toEqual({
      allowed: false,
      code: DATASET_AUDIENCE_FORBIDDEN_CODE,
      reason: 'unauthenticated',
    });
    expect(checkDatasetAudience({ audience: { scope: 'all_signed_in' } }, undefined)).toEqual({
      allowed: false,
      code: DATASET_AUDIENCE_FORBIDDEN_CODE,
      reason: 'unauthenticated',
    });
  });

  it('allows any signed-in user when audience is omitted or all_signed_in', () => {
    for (const u of [viewer, manager, pulseAdmin, operator, previewRenderer]) {
      expect(checkDatasetAudience({}, u)).toEqual({ allowed: true });
      expect(checkDatasetAudience({ audience: { scope: 'all_signed_in' } }, u)).toEqual({
        allowed: true,
      });
    }
  });

  it('enforces group membership with case/path normalization and no implicit admin bypass', () => {
    const restricted = { audience: { scope: 'groups' as const, groups: ['  managers  '] } };
    expect(checkDatasetAudience(restricted, manager)).toEqual({ allowed: true });
    expect(checkDatasetAudience(restricted, viewer)).toEqual({
      allowed: false,
      code: DATASET_AUDIENCE_FORBIDDEN_CODE,
      reason: 'audience_mismatch',
    });
    expect(checkDatasetAudience(restricted, pulseAdmin)).toEqual({
      allowed: false,
      code: DATASET_AUDIENCE_FORBIDDEN_CODE,
      reason: 'audience_mismatch',
    });
    expect(checkDatasetAudience(restricted, spokeAdmin)).toEqual({
      allowed: false,
      code: DATASET_AUDIENCE_FORBIDDEN_CODE,
      reason: 'audience_mismatch',
    });
  });

  it('allows admins when explicitly listed in roles or groups', () => {
    const withRole = {
      audience: { scope: 'groups' as const, groups: ['managers'], roles: ['Pulse-Admin'] },
    };
    expect(checkDatasetAudience(withRole, pulseAdmin)).toEqual({ allowed: true });
    expect(checkDatasetAudience(withRole, manager)).toEqual({ allowed: true });
    expect(checkDatasetAudience(withRole, spokeAdmin)).toEqual({
      allowed: false,
      code: DATASET_AUDIENCE_FORBIDDEN_CODE,
      reason: 'audience_mismatch',
    });
  });

  it('unconditionally refuses operator and viewerOnly sessions on restricted datasets', () => {
    const restricted = {
      audience: { scope: 'groups' as const, groups: ['managers'], roles: ['pulse-viewer'] },
    };
    expect(checkDatasetAudience(restricted, operator)).toEqual({
      allowed: false,
      code: DATASET_AUDIENCE_FORBIDDEN_CODE,
      reason: 'restricted_session',
    });
    expect(checkDatasetAudience(restricted, previewRenderer)).toEqual({
      allowed: false,
      code: DATASET_AUDIENCE_FORBIDDEN_CODE,
      reason: 'restricted_session',
    });
  });

  it('fails closed on unknown scope, malformed audience, or empty normalized lists', () => {
    expect(checkDatasetAudience({ audience: { scope: 'custom' } as never }, manager)).toEqual({
      allowed: false,
      code: DATASET_AUDIENCE_FORBIDDEN_CODE,
      reason: 'unknown_scope',
    });
    expect(checkDatasetAudience({ audience: null as never }, manager)).toEqual({
      allowed: false,
      code: DATASET_AUDIENCE_FORBIDDEN_CODE,
      reason: 'invalid_audience',
    });
    expect(
      checkDatasetAudience({ audience: { scope: 'groups', groups: ['   ', '/'] } }, manager),
    ).toEqual({
      allowed: false,
      code: DATASET_AUDIENCE_FORBIDDEN_CODE,
      reason: 'empty_audience',
    });
  });
});

describe('runNamedDatasetQuery & resolveDocumentData audience integration', () => {
  it('fails closed when user context is omitted on a restricted dataset', async () => {
    mocks.manifests['payroll-summary'] = {
      ...BASE_MANIFEST,
      audience: { scope: 'groups', groups: ['managers'] },
    };
    const res = await runNamedDatasetQuery('payroll-summary', { select: [{ col: 'metric' }] });
    expect(res).toEqual({
      ok: false,
      forbidden: true,
      code: DATASET_AUDIENCE_FORBIDDEN_CODE,
    });
    expect(mocks.runStructuredQuery).not.toHaveBeenCalled();
  });

  it('resolves v2 dashboard data only for authorized users and returns non-leaky error when forbidden', async () => {
    mocks.manifests['payroll-summary'] = {
      ...BASE_MANIFEST,
      audience: { scope: 'groups', groups: ['managers'] },
    };
    const doc: DashboardDocV2 = {
      schema: 'pulse.dashboard.v2',
      id: 'exec-doc',
      section: 'finance',
      title: 'Executive View',
      visibility: 'shared',
      blocks: [
        {
          id: 't1',
          type: 'table',
          dataSource: { ref: 'payroll-summary', query: { select: [{ col: 'metric' }] } },
          columns: [{ field: 'metric', label: 'Metric' }],
        },
      ],
    };

    const denied = await resolveDocumentData(doc, {
      user: { id: 'u1', roles: ['pulse-viewer'], groups: ['engineering'] },
    });
    const deniedEntries = [...denied.values()];
    expect(deniedEntries).toEqual([{ error: 'access restricted for this dataset' }]);
    expect(mocks.runStructuredQuery).not.toHaveBeenCalled();

    const allowed = await resolveDocumentData(doc, {
      user: { id: 'u2', roles: ['pulse-viewer'], groups: ['managers'] },
    });
    expect([...allowed.values()]).toEqual([{ rows: [{ metric: 42 }] }]);
    expect(mocks.runStructuredQuery).toHaveBeenCalledOnce();
  });
});
