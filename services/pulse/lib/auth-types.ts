/** Extended session types for Keycloak role-based access */

export interface PulseUser {
  id: string;
  name?: string | null;
  email?: string | null;
  image?: string | null;
  roles: string[];
  /** Bare group names from the OIDC `groups` claim (last path segment). */
  groups?: string[];
  /** Hub-admin operator session (MS11, lib/operator.ts): viewer only, never admin. */
  operator?: boolean;
  /** Tenant-scoped dashboard render/preview session (PL F7): viewer only, single-path scoped. */
  viewerOnly?: boolean;
  /** Single pathname a viewerOnly session may view (e.g. /dashboards/ops/health or /dashboards/preview). */
  allowedPath?: string;
}

export interface PulseSession {
  user: PulseUser;
  expires: string;
}

/** Check if user has a specific role */
export function hasRole(user: PulseUser | undefined, role: string): boolean {
  return user?.roles?.includes(role) ?? false;
}

/** Check if user is a Pulse admin. An operator or viewerOnly session never is, whatever its roles say. */
export function isAdmin(user: PulseUser | undefined): boolean {
  if (user?.operator === true || user?.viewerOnly === true) return false;
  return hasRole(user, 'pulse-admin');
}

/** Check if user has at least viewer access */
export function isViewer(user: PulseUser | undefined): boolean {
  return hasRole(user, 'pulse-admin') || hasRole(user, 'pulse-viewer');
}
