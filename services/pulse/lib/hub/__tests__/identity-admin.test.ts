import { describe, expect, it } from 'vitest';
import type { PulseUser } from '@/lib/auth-types';
import {
  evaluateIdentityAdminAccess,
  identityAdminGroupFromEnv,
  realmManagementRolesFromClaims,
  safeIdentityAdminHref,
} from '../identity-admin';

const HUB_ADMIN: PulseUser = {
  id: 'u-admin',
  email: 'operator@example.test',
  roles: ['pulse-admin', 'pulse-viewer', 'hub-admin'],
  groups: ['hub-admins'],
};

const HUB_VIEWER: PulseUser = {
  id: 'u-viewer',
  email: 'viewer@example.test',
  roles: ['pulse-viewer'],
  groups: ['hub-viewers'],
};

const OPERATOR_SESSION: PulseUser = {
  id: 'operator:operator@example.test',
  email: 'operator@example.test',
  roles: ['pulse-admin', 'pulse-viewer'],
  groups: ['hub-admins'],
  operator: true,
};

const VIEWER_ONLY: PulseUser = {
  id: 'viewer-only',
  roles: ['pulse-admin', 'pulse-viewer'],
  groups: ['hub-admins'],
  viewerOnly: true,
};

describe('identityAdminGroupFromEnv (#2380)', () => {
  it('defaults to null when unset or blank', () => {
    expect(identityAdminGroupFromEnv({})).toBeNull();
    expect(identityAdminGroupFromEnv({ PULSE_IDENTITY_ADMIN_GROUP: '   ' })).toBeNull();
  });

  it('accepts a dedicated human-only group name (bare or slash-prefixed)', () => {
    expect(
      identityAdminGroupFromEnv({ PULSE_IDENTITY_ADMIN_GROUP: 'hub-identity-operators' }),
    ).toBe('hub-identity-operators');
    expect(
      identityAdminGroupFromEnv({ PULSE_IDENTITY_ADMIN_GROUP: '/platform/keycloak-console-users' }),
    ).toBe('keycloak-console-users');
  });

  it.each([
    'hub-admins',
    '/hub-admins',
    'HUB-ADMINS',
    'operators',
    'hub-viewers',
    'pulse-admins',
    'pulse-viewers',
    'spoke-admins',
    'spoke-users',
  ])('refuses broad or shared group %s (fails closed)', (group) => {
    expect(identityAdminGroupFromEnv({ PULSE_IDENTITY_ADMIN_GROUP: group })).toBeNull();
  });

  it('refuses invalid group names', () => {
    expect(identityAdminGroupFromEnv({ PULSE_IDENTITY_ADMIN_GROUP: 'bad group!' })).toBeNull();
    expect(identityAdminGroupFromEnv({ PULSE_IDENTITY_ADMIN_GROUP: '../escape' })).toBeNull();
  });
});

describe('realmManagementRolesFromClaims (#2380)', () => {
  it('returns recognized realm-management roles sorted and deduplicated', () => {
    expect(
      realmManagementRolesFromClaims({
        resource_access: {
          'realm-management': {
            roles: ['view-users', 'query-users', 'view-users', 'unknown-custom-role', 'view-realm'],
          },
          pulse: { roles: ['hub-admin'] },
        },
      }),
    ).toEqual(['query-users', 'view-realm', 'view-users']);
  });

  it('returns empty for claims without realm-management roles', () => {
    expect(realmManagementRolesFromClaims(null)).toEqual([]);
    expect(realmManagementRolesFromClaims({ groups: ['hub-admins'] })).toEqual([]);
    expect(
      realmManagementRolesFromClaims({
        resource_access: { 'realm-management': { roles: ['not-a-console-role'] } },
      }),
    ).toEqual([]);
  });

  it('returns empty for service-account tokens (automated responders are not human console operators)', () => {
    expect(
      realmManagementRolesFromClaims({
        preferred_username: 'service-account-control-api-directory',
        resource_access: { 'realm-management': { roles: ['view-users', 'realm-admin'] } },
      }),
    ).toEqual([]);
  });
});

describe('evaluateIdentityAdminAccess (#2380)', () => {
  it('denies viewers, signed-out, operator, and viewerOnly users even with claims or groups', () => {
    const claimsWithRole = [{ resource_access: { 'realm-management': { roles: ['view-users'] } } }];
    for (const user of [undefined, HUB_VIEWER, OPERATOR_SESSION, VIEWER_ONLY]) {
      expect(
        evaluateIdentityAdminAccess({
          user,
          tokenClaims: claimsWithRole,
          operatorGroup: 'hub-identity-operators',
        }),
      ).toEqual({
        allowed: false,
        reason: 'not-admin',
        roles: [],
        operatorGroup: 'hub-identity-operators',
      });
    }
  });

  it('denies a hub admin whose token has only hub-admins and no realm-management roles', () => {
    expect(
      evaluateIdentityAdminAccess({
        user: HUB_ADMIN,
        tokenClaims: [{ groups: ['hub-admins'], preferred_username: 'operator@example.test' }],
      }),
    ).toEqual({
      allowed: false,
      reason: 'missing-console-role',
      roles: [],
      operatorGroup: null,
    });
  });

  it('denies a service-account token even if paired with an admin user object', () => {
    expect(
      evaluateIdentityAdminAccess({
        user: HUB_ADMIN,
        tokenClaims: [
          {
            preferred_username: 'service-account-hub-responder',
            resource_access: { 'realm-management': { roles: ['view-users'] } },
          },
        ],
      }),
    ).toEqual({
      allowed: false,
      reason: 'not-admin',
      roles: [],
      operatorGroup: null,
    });
  });

  it('allows a hub admin with least-privilege read-only realm-management roles', () => {
    expect(
      evaluateIdentityAdminAccess({
        user: HUB_ADMIN,
        tokenClaims: [
          {
            preferred_username: 'operator@example.test',
            resource_access: {
              'realm-management': { roles: ['view-users', 'query-users', 'query-groups'] },
            },
          },
        ],
      }),
    ).toEqual({
      allowed: true,
      reason: 'console-role',
      roles: ['query-groups', 'query-users', 'view-users'],
      operatorGroup: null,
    });
  });

  it('allows a hub admin in a dedicated human-only operator group when configured', () => {
    const user: PulseUser = {
      ...HUB_ADMIN,
      groups: ['hub-admins', 'hub-identity-operators'],
    };
    expect(
      evaluateIdentityAdminAccess({
        user,
        tokenClaims: [{ groups: ['hub-admins', 'hub-identity-operators'] }],
        operatorGroup: 'hub-identity-operators',
      }),
    ).toEqual({
      allowed: true,
      reason: 'operator-group',
      roles: [],
      operatorGroup: 'hub-identity-operators',
    });
  });

  it('refuses hub-admins even if passed directly as operatorGroup', () => {
    expect(
      evaluateIdentityAdminAccess({
        user: HUB_ADMIN,
        tokenClaims: [{ groups: ['hub-admins'] }],
        operatorGroup: 'hub-admins',
      }),
    ).toEqual({
      allowed: false,
      reason: 'missing-console-role',
      roles: [],
      operatorGroup: null,
    });
  });
});

describe('safeIdentityAdminHref (#2380)', () => {
  it('accepts https URLs and rejects unsafe schemes', () => {
    expect(
      safeIdentityAdminHref({ identity: 'https://auth.example.test/admin/hub/console/' }),
    ).toBe('https://auth.example.test/admin/hub/console/');
    expect(safeIdentityAdminHref({ identity: 'javascript:alert(1)' })).toBeNull();
    expect(
      safeIdentityAdminHref({ identity: 'http://auth.example.test/admin/hub/console/' }),
    ).toBeNull();
    expect(safeIdentityAdminHref({ identity: 'data:text/html,hi' })).toBeNull();
    expect(safeIdentityAdminHref({})).toBeNull();
  });
});
