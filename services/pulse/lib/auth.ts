import NextAuth, { type NextAuthConfig } from 'next-auth';
import Credentials from 'next-auth/providers/credentials';
import Keycloak from 'next-auth/providers/keycloak';
import { getConfig, issuerUrl, type PulseConfig } from '@/lib/config';
import {
  captureHumanToken,
  capturesHumanToken,
  ensureFreshHumanToken,
  type HubHumanToken,
  humanState,
  type RefreshDeps,
} from '@/lib/human/session';
import { pulseMode } from '@/lib/modules';
import {
  authorizeOperator,
  isDashboardScopedPath,
  OPERATOR_PROVIDER_ID,
  OPERATOR_SESSION_SECONDS,
  operatorProviderEnabled,
} from '@/lib/operator';
import { evaluateSession } from '@/lib/session-policy';
import {
  claimGroupNames,
  decodeTokenClaims,
  type RoleClaims,
  rolesFromClaims,
} from '@/lib/website/publish-roles';

/**
 * Pulse OIDC auth against the tenant Keycloak realm (client-<slug>, client
 * `pulse`). Everything comes from the runtime config (ConfigMap pulse-config)
 * and the pulse-secrets Secret:
 *   KEYCLOAK_URL, KEYCLOAK_REALM, KEYCLOAK_CLIENT_ID   realm and client
 *   PULSE_OIDC_CLIENT_SECRET                            client secret
 *   PULSE_AUTH_SECRET                                   session JWT key
 *   PULSE_PUBLIC_URL                                    canonical https origin
 *
 * Roles: `pulse-admin` / `pulse-viewer` from realm roles when the realm maps
 * them, otherwise from group membership (`pulse-admins` / `pulse-viewers`,
 * claim `groups` from the platform's default client scope).
 * `spoke-admin`, `spoke-user`, and `hub-admin` come from the same claim, plus
 * `realm_access.roles` and `resource_access.<client>.roles`
 * (`lib/website/publish-roles.ts`). They decide who may approve or cancel a
 * production publish. `pulse-admin` does not. See docs/runbooks/site-publish-roles.md.
 * The role list is snapshotted at sign-in and recomputed when the access token
 * is refreshed; the publish confirm decision additionally recomputes from the
 * current tokens (confirmPublishRoles), so a session that predates a group
 * grant is not stuck without the role.
 *
 * wellKnown is proxied through /api/auth/discovery to switch off RFC 9207 iss
 * enforcement (Keycloak advertises it but omits `iss` on some responses).
 *
 * Hub mode (HP02): the Keycloak access token, its expiry and the refresh token are kept in the encrypted JWT
 * session under `hub` so Pulse can call the Control API as the signed-in hub admin. They never reach the
 * `session` callback output (the browser sees only `humanPrincipal`: active | retry | reauth | none). The jwt
 * callback refreshes the access token within 60 s of expiry. Only a refused refresh (Keycloak 400 invalid_grant or
 * 401, or a malformed 200) drops the tokens and persists `reauth`. A transient failure (network, timeout, 5xx)
 * persists the token set unchanged, refresh token included: the expired access token is not used for this request
 * (`retry`) and the next request refreshes again, so one Keycloak blip does not sign the admin out of hub-admin
 * mode (lib/human/session.ts). Server code reads the token through lib/hub/human-token.ts (hub) or
 * lib/human/token.ts humanAccessFor("spoke") only.
 *
 * Spoke mode (secret entry, Casey 2026-10-09): the same token set is kept, with the same encryption, refresh and
 * fail-closed handling, but only when the sign-in carries `pulse-admin` or `spoke-admin` (tenant realm groups
 * `pulse-admins` / `spoke-admins`). A spoke admin then enters integration credentials on Admin -> Integrations as
 * themself: the Control API accepts the tenant realm token (issuer in OIDC_ISSUERS as `tenant:<slug>`, audience
 * `control-api` from the tenant realm `pulse` client) and maps `spoke-admins` to `spoke-admin` for that slug only.
 * Viewers keep no token.
 *
 * Operator sign-in (MS11, lib/operator.ts): a Credentials provider `axle-operator`, registered only when the Control
 * API is configured, consumes a one-time ticket the Control API minted for a hub-realm hub admin and opens a
 * viewer-only session (`operator: true`, roles [pulse-viewer], no Keycloak token) that expires 15 minutes after
 * sign-in: the jwt callback drops it then, whatever the cookie's maxAge. isAdmin() is false for it and the middleware
 * refuses its writes.
 *
 * The config is built lazily per request so `next build` (no tenant env) can
 * evaluate the module.
 */

export { canCancelPublishRole, rolesFromClaims } from '@/lib/website/publish-roles';

export function authSecret(): string | undefined {
  return process.env.PULSE_AUTH_SECRET || process.env.AUTH_SECRET || undefined;
}

/** Realm token endpoint and the confidential client's credentials, for refresh_token grants. */
export function refreshDeps(cfg: PulseConfig = getConfig()): RefreshDeps {
  return {
    tokenUrl: `${issuerUrl(cfg)}/protocol/openid-connect/token`,
    clientId: cfg.auth.clientId,
    clientSecret: process.env.PULSE_OIDC_CLIENT_SECRET ?? '',
  };
}

export function buildAuthConfig(): NextAuthConfig {
  const cfg = getConfig();
  const publicUrl = cfg.tenant.publicUrl ?? process.env.AUTH_URL ?? '';
  const groups = { admin: cfg.auth.adminGroup, viewer: cfg.auth.viewerGroup };
  return {
    secret: authSecret(),
    trustHost: true,
    basePath: '/api/auth',
    providers: [
      Keycloak({
        clientId: cfg.auth.clientId,
        clientSecret: process.env.PULSE_OIDC_CLIENT_SECRET ?? '',
        issuer: issuerUrl(cfg),
        wellKnown: `${publicUrl}/api/auth/discovery`,
        // The realm bootstrap (charts/axle-hub ensure_groups_scope / ensure_client) attaches the `groups`
        // scope (oidc-group-membership-mapper, full.path false) as a default scope of the pulse client, so
        // Keycloak writes the claim anyway. Ask for it explicitly too, as the step-up on the same client
        // always did, so a client whose scope was set up by hand still carries it (2026-11-01).
        authorization: { params: { scope: 'openid email profile groups' } },
      }),
      ...(operatorProviderEnabled()
        ? [
            Credentials({
              id: OPERATOR_PROVIDER_ID,
              name: 'Brightwire hub admin',
              credentials: { ticket: {} },
              authorize: (credentials) => authorizeOperator(credentials),
            }),
          ]
        : []),
    ],
    callbacks: {
      async jwt({ token, account, profile, user }) {
        if (account?.provider === OPERATOR_PROVIDER_ID) {
          // Operator sign-in: viewer only, no Keycloak tokens, 15 minutes from now.
          const u = user as
            | {
                email?: string | null;
                name?: string | null;
                operator?: boolean;
                viewerOnly?: boolean;
                allowedPath?: string;
              }
            | undefined;
          if (!u?.operator || !u.email) return null;
          if (u.viewerOnly === true && !isDashboardScopedPath(u.allowedPath)) return null;
          for (const k of Object.keys(token))
            if (!['name', 'email', 'picture', 'sub', 'iat', 'exp', 'jti'].includes(k))
              delete token[k];
          token.name = u.name ?? 'Brightwire hub admin';
          token.email = u.email;
          token.roles = ['pulse-viewer'];
          token.groups = [];
          token.operator = true;
          token.operatorExpiresAt = Date.now() + OPERATOR_SESSION_SECONDS * 1000;
          token.keycloakSub = `operator:${u.email}`;
          if (u.viewerOnly === true) {
            token.viewerOnly = true;
            token.allowedPath = u.allowedPath;
          }
          return token;
        }
        if (token.operator) {
          // Never refreshed into a longer session, never upgraded: expired means signed out.
          if (typeof token.operatorExpiresAt !== 'number' || Date.now() >= token.operatorExpiresAt)
            return null;
          if (token.viewerOnly === true && !isDashboardScopedPath(token.allowedPath)) return null;
          delete token.hub;
          token.roles = ['pulse-viewer'];
          token.groups = [];
          return token;
        }
        if (account && profile) {
          const now = Date.now();
          if (account.id_token) token.idToken = account.id_token;
          const claims = [
            profile as RoleClaims,
            decodeTokenClaims(account.id_token),
            decodeTokenClaims(account.access_token),
          ];
          token.roles = [...new Set(claims.flatMap((c) => rolesFromClaims(c, groups)))];
          token.groups = [...new Set(claims.flatMap((c) => claimGroupNames(c?.groups)))];
          token.keycloakSub = profile.sub;
          token.sessionStartedAt = now;
          token.sessionMaxExpiresAt = now + cfg.auth.sessionMaxSeconds * 1000;
          token.lastActivityAt = now;
          // Hub: every sign-in (HP02). Spoke: Pulse admins and spoke admins only (secret entry, 2026-10-09).
          const hub = capturesHumanToken(pulseMode(), token.roles as string[])
            ? captureHumanToken(account)
            : null;
          if (hub) token.hub = hub;
          else delete token.hub;
        } else {
          const stampedAt = Date.now();
          // Tokens minted before idle/max tracking get a bounded window once.
          // Do not derive these from `iat`: Auth.js resets `iat` on every re-encode.
          if (typeof token.sessionMaxExpiresAt !== 'number') {
            token.sessionMaxExpiresAt = stampedAt + cfg.auth.sessionMaxSeconds * 1000;
          }
          if (typeof token.lastActivityAt !== 'number') {
            token.lastActivityAt = stampedAt;
          }
          const mode = pulseMode();
          const check = evaluateSession(token as Record<string, unknown>, {
            mode,
            idleSeconds: cfg.auth.sessionIdleSeconds,
            maxSeconds: cfg.auth.sessionMaxSeconds,
            now: Date.now(),
            requireTimestamps: false,
          });
          if (!check.valid) return null;
          if (token.hub) {
            // Persists either a fresh token set, the unchanged one (transient failure: retried next request), or
            // ends the Pulse session in hub mode when Keycloak refuses the refresh token (axle #98).
            const prev = token.hub as HubHumanToken;
            const hub = await ensureFreshHumanToken(prev, refreshDeps(cfg));
            if (hub) {
              if (mode === 'hub' && hub.error === 'refresh-failed') {
                return null;
              }
              if (hub !== prev) {
                // A refreshed access token re-carries the realm's current claims: recompute the roles the
                // sign-in snapshotted, so a session that predates a group grant picks it up (2026-11-01).
                const freshAccessClaims = decodeTokenClaims(hub.accessToken);
                const readd = [token.idToken, hub.accessToken].flatMap((j) =>
                  typeof j === 'string' && j ? rolesFromClaims(decodeTokenClaims(j), groups) : [],
                );
                if (readd.length)
                  token.roles = [
                    ...new Set([...((token.roles as string[] | undefined) ?? []), ...readd]),
                  ];
                // Refresh groups from the fresh access token when it carries a `groups` claim so both
                // newly granted and revoked group memberships take effect on refresh (PL Q8).
                if (freshAccessClaims && 'groups' in freshAccessClaims) {
                  token.groups = claimGroupNames(freshAccessClaims.groups);
                }
              }
              token.hub = hub;
            } else delete token.hub;
          }
        }
        return token;
      },
      async session({ session, token }) {
        if (session.user) {
          (session.user as unknown as Record<string, unknown>).roles =
            (token.roles as string[]) ?? [];
          (session.user as unknown as Record<string, unknown>).groups =
            (token.groups as string[]) ?? [];
          (session.user as unknown as Record<string, unknown>).id = token.keycloakSub as string;
        }
        if (token.operator === true) {
          if (session.user) {
            (session.user as unknown as Record<string, unknown>).operator = true;
            if (token.viewerOnly === true) {
              (session.user as unknown as Record<string, unknown>).viewerOnly = true;
              if (typeof token.allowedPath === 'string') {
                (session.user as unknown as Record<string, unknown>).allowedPath =
                  token.allowedPath;
              }
            }
          }
          (session as unknown as Record<string, unknown>).operator = true;
          if (typeof token.operatorExpiresAt === 'number')
            (session as unknown as Record<string, unknown>).expires = new Date(
              token.operatorExpiresAt,
            ).toISOString();
        } else if (
          typeof token.sessionMaxExpiresAt === 'number' ||
          typeof token.lastActivityAt === 'number'
        ) {
          const check = evaluateSession(token as Record<string, unknown>, {
            mode: pulseMode(),
            idleSeconds: cfg.auth.sessionIdleSeconds,
            maxSeconds: cfg.auth.sessionMaxSeconds,
            now: Date.now(),
            requireTimestamps: false,
          });
          if (check.valid) {
            (session as unknown as Record<string, unknown>).expires = new Date(
              check.effectiveExpiresAt,
            ).toISOString();
          }
        }
        // State only. Never copy token.hub (or token.idToken) into the session: it is sent to the browser.
        (session as unknown as Record<string, unknown>).humanPrincipal = humanState(
          token.hub as HubHumanToken | undefined,
        );
        return session;
      },
    },
    pages: { signIn: '/auth/signin' },
    session: {
      strategy: 'jwt',
      maxAge: cfg.auth.sessionIdleSeconds,
      updateAge: Math.min(300, Math.floor(cfg.auth.sessionIdleSeconds / 2)),
    },
  };
}

export const { handlers, auth, signIn, signOut } = NextAuth(() => buildAuthConfig());
