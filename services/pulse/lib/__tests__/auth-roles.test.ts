import { describe, expect, it } from 'vitest';
import { rolesFromClaims } from '../website/publish-roles';

describe('rolesFromClaims spoke groups', () => {
  const groups = { admin: 'pulse-admins', viewer: 'pulse-viewers' };
  it('maps spoke-admins and spoke-users, and does not treat pulse-admin as a publish role', () => {
    expect(rolesFromClaims({ groups: ['/spoke-admins', 'pulse-viewers'] }, groups).sort()).toEqual([
      'pulse-viewer',
      'spoke-admin',
    ]);
    expect(
      rolesFromClaims(
        { groups: ['spoke-users'], realm_access: { roles: ['pulse-admin'] } },
        groups,
      ).sort(),
    ).toEqual(['pulse-admin', 'pulse-viewer', 'spoke-user']);
    expect(rolesFromClaims({ groups: ['hub-admins'] }, groups)).toContain('hub-admin');
    expect(rolesFromClaims({ groups: ['operators'] }, groups)).toContain('hub-admin');
    expect(rolesFromClaims({ realm_access: { roles: ['pulse-admin'] } }, groups)).not.toContain(
      'spoke-admin',
    );
  });
  it('maps a string groups claim and resource_access.<client>.roles at sign-in too (2026-11-01)', () => {
    expect(rolesFromClaims({ groups: '/spoke-admins' }, groups)).toContain('spoke-admin');
    expect(rolesFromClaims({ groups: 'hub-admins' }, groups)).toContain('hub-admin');
    expect(
      rolesFromClaims({ resource_access: { pulse: { roles: ['spoke-admin'] } } }, groups),
    ).toContain('spoke-admin');
    expect(
      rolesFromClaims(
        { resource_access: { pulse: { roles: ['hub-admin'] } }, groups: 'spoke-users' },
        groups,
      ).sort(),
    ).toEqual(['hub-admin', 'spoke-user']);
  });
});
