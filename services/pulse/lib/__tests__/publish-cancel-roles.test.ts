import { describe, expect, it } from 'vitest';
import {
  canCancelPublishRole,
  claimGroupNames,
  confirmPublishRoles,
  decodeTokenClaims,
  publishRolesFromClaims,
  roleClaimSources,
  rolesFromClaims,
} from '../website/publish-roles';

const GROUPS = { admin: 'pulse-admins', viewer: 'pulse-viewers' };

describe('Pulse session roles for cancel', () => {
  it('spoke-admins and hub-admins can cancel; pulse-admin and spoke-user cannot', () => {
    expect(canCancelPublishRole(['spoke-admin'])).toBe(true);
    expect(canCancelPublishRole(['hub-admin', 'pulse-viewer'])).toBe(true);
    expect(canCancelPublishRole(['pulse-admin', 'pulse-viewer'])).toBe(false);
    expect(canCancelPublishRole(undefined)).toBe(false);
    expect(rolesFromClaims({ groups: ['/spokes/ec/spoke-admins'] }, GROUPS)).toContain(
      'spoke-admin',
    );
    expect(rolesFromClaims({ groups: ['hub-admins'] }, GROUPS)).toContain('hub-admin');
    expect(rolesFromClaims({ groups: ['/operators'] }, GROUPS)).toContain('hub-admin');
    expect(rolesFromClaims({ realm_access: { roles: ['spoke-user'] } }, GROUPS)).not.toContain(
      'spoke-admin',
    );
    expect(rolesFromClaims({ realm_access: { roles: ['spoke-admin'] } }, GROUPS)).toContain(
      'spoke-admin',
    );
  });
});

describe('claim sources: groups, realm_access.roles, resource_access.<client>.roles', () => {
  it('a groups array, a bare string and a /path string all name their group (a string is one group, never characters)', () => {
    expect(claimGroupNames(['hub-admins'])).toEqual(['hub-admins']);
    expect(claimGroupNames('/hub-admins')).toEqual(['hub-admins']);
    expect(claimGroupNames('spoke-admins')).toEqual(['spoke-admins']);
    expect(claimGroupNames(['/spokes/ec/spoke-admins', 'pulse-viewers'])).toEqual([
      'spoke-admins',
      'pulse-viewers',
    ]);
    expect(claimGroupNames(undefined)).toEqual([]);
    expect(claimGroupNames('')).toEqual([]);
  });

  it('hub-admin from a groups array and from a groups string, bare or /path', () => {
    expect(rolesFromClaims({ groups: ['hub-admins'] }, GROUPS)).toContain('hub-admin');
    expect(rolesFromClaims({ groups: '/hub-admins' }, GROUPS)).toContain('hub-admin');
    expect(rolesFromClaims({ groups: 'hub-admins' }, GROUPS)).toContain('hub-admin');
    // The old reader iterated a string as characters and missed the group entirely.
    expect(publishRolesFromClaims({ groups: '/hub-admins' })).toEqual(['hub-admin']);
  });

  it('spoke-admin from a groups string and from resource_access.<client>.roles', () => {
    expect(rolesFromClaims({ groups: 'spoke-admins' }, GROUPS)).toContain('spoke-admin');
    expect(
      publishRolesFromClaims({ resource_access: { pulse: { roles: ['spoke-admin'] } } }),
    ).toEqual(['spoke-admin']);
    expect(
      publishRolesFromClaims({
        resource_access: { 'control-api': { roles: ['hub-admin', 'default-roles'] } },
      }),
    ).toEqual(['hub-admin']);
    expect(
      rolesFromClaims(
        {
          groups: ['/spokes/ec/spoke-admins'],
          resource_access: { pulse: { roles: ['spoke-admin'] } },
        },
        GROUPS,
      ),
    ).toContain('spoke-admin');
    // A non-array resource_access entry or role list is ignored, not a crash.
    expect(publishRolesFromClaims({ resource_access: { pulse: null } })).toEqual([]);
    expect(
      publishRolesFromClaims({ resource_access: { pulse: { roles: 'spoke-admin' } } }),
    ).toEqual([]);
  });

  it('realm_access role names still map, and a role absent everywhere maps to nothing', () => {
    expect(
      publishRolesFromClaims({ realm_access: { roles: ['spoke-admin', 'offline_access'] } }),
    ).toEqual(['spoke-admin']);
    expect(publishRolesFromClaims({ groups: ['pulse-viewers'] })).toEqual([]);
    expect(publishRolesFromClaims(null)).toEqual([]);
    expect(publishRolesFromClaims(undefined)).toEqual([]);
  });
});

describe('confirm-time role recomputation', () => {
  it('a session frozen without the role picks it up from the current access token or ID token', () => {
    // The incident shape: session roles snapshotted at a sign-in that predates the spoke-admins grant.
    const fromAccess = confirmPublishRoles(['pulse-admin', 'pulse-viewer'], {
      idToken: null,
      accessToken: { groups: ['spoke-admins'] },
    });
    expect(fromAccess.roles).toContain('spoke-admin');
    const fromIdToken = confirmPublishRoles(['pulse-viewer'], {
      idToken: { groups: '/spoke-admins' },
      accessToken: null,
    });
    expect(fromIdToken.roles).toContain('spoke-admin');
    const fromResourceAccess = confirmPublishRoles(['pulse-viewer'], {
      idToken: null,
      accessToken: { resource_access: { pulse: { roles: ['spoke-admin'] } } },
    });
    expect(fromResourceAccess.roles).toContain('spoke-admin');
  });

  it('a pulse-admin or spoke-user session whose tokens carry no publish role keeps none', () => {
    const out = confirmPublishRoles(['pulse-admin', 'pulse-viewer'], {
      idToken: { groups: ['pulse-admins'] },
      accessToken: { groups: 'pulse-admins' },
    });
    expect(out.roles).not.toContain('spoke-admin');
    expect(out.roles).not.toContain('hub-admin');
    const spokeUser = confirmPublishRoles(['spoke-user', 'pulse-viewer'], {
      idToken: { groups: ['spoke-users'] },
      accessToken: null,
    });
    expect(spokeUser.roles).not.toContain('spoke-admin');
  });

  it('names the claim sources checked as names and types only — no group values, no email, no token material', () => {
    const out = confirmPublishRoles(['pulse-admin'], {
      idToken: { groups: '/spoke-admins', email: 'casey@example.test' },
      accessToken: {
        realm_access: { roles: ['spoke-admin'] },
        resource_access: { pulse: { roles: ['spoke-admin'] } },
      },
    });
    expect(out.sources).toEqual([
      'session-roles',
      'id-token:groups=string',
      'access-token:realm_access.roles=array+resource_access.pulse.roles=array',
    ]);
    const none = confirmPublishRoles([], {
      idToken: { sub: 'kc-sub-1' },
      accessToken: { aud: 'pulse' },
    });
    expect(none.sources).toEqual([
      'session-roles:empty',
      'id-token:no-role-claims',
      'access-token:no-role-claims',
    ]);
    const noTokens = confirmPublishRoles(['pulse-viewer'], { idToken: null, accessToken: null });
    expect(noTokens.sources).toEqual(['session-roles']);
    for (const s of [...out.sources, ...none.sources]) {
      expect(s).not.toContain('spoke-admins');
      expect(s).not.toContain('example.test');
    }
    expect(roleClaimSources(null)).toEqual([]);
  });

  it('current: a decodable access token, a step-up ID token, or a sign-in ID token under five minutes old', () => {
    const now = 1_800_000_000_000;
    const iat = (ageMs: number) => Math.floor((now - ageMs) / 1000);
    expect(
      confirmPublishRoles(['pulse-viewer'], { idToken: null, accessToken: null }, now).current,
    ).toBe(false);
    expect(
      confirmPublishRoles(
        ['pulse-viewer'],
        { idToken: { iat: iat(14 * 86_400_000) }, accessToken: null },
        now,
      ).current,
    ).toBe(false);
    expect(
      confirmPublishRoles(
        ['pulse-viewer'],
        { idToken: { iat: iat(60_000) }, accessToken: null },
        now,
      ).current,
    ).toBe(true);
    expect(
      confirmPublishRoles(['pulse-viewer'], { idToken: null, accessToken: { aud: 'pulse' } }, now)
        .current,
    ).toBe(true);
    const stepup = confirmPublishRoles(
      ['pulse-viewer'],
      { idToken: null, accessToken: null, stepupIdToken: { groups: ['spoke-admins'] } },
      now,
    );
    expect(stepup.current).toBe(true);
    expect(stepup.roles).toContain('spoke-admin');
    expect(stepup.sources).toEqual(['session-roles', 'stepup-id-token:groups=array']);
  });

  it('decodes JWT claims for the sources above and refuses anything else', () => {
    const b = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    expect(
      decodeTokenClaims(`${b({ alg: 'RS256' })}.${b({ groups: ['spoke-admins'] })}.sig`),
    ).toEqual({ groups: ['spoke-admins'] });
    expect(decodeTokenClaims('not-a-jwt')).toBeNull();
    expect(decodeTokenClaims('')).toBeNull();
    expect(decodeTokenClaims(null)).toBeNull();
    expect(decodeTokenClaims(`${b({ alg: 'RS256' })}.${b([1, 2])}.sig`)).toBeNull();
  });
});
