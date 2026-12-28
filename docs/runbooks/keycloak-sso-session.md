# Runbook: Keycloak SSO session length (hub MCP login)

## Why the hub session is 12 hours idle / 24 hours max

Keycloak's built-in defaults are `ssoSessionIdleTimeout` 1800 (30 minutes) and
`ssoSessionMaxLifespan` 36000 (10 hours). The realm bootstrap used to leave
both unset, so the hub realm kept them. An MCP OAuth client (Cursor, and the
other public PKCE clients on the hub realm) holds a refresh token that dies
with that user session. After 30 minutes without a refresh, the next call
cannot mint a new access token and the person has to sign in again.

The hub realm therefore converges, on every realm-bootstrap run:

| Field | Seconds | Meaning |
|---|---|---|
| `ssoSessionIdleTimeout` | 43200 | 12 hours idle |
| `ssoSessionMaxLifespan` | 86400 | 24 hours absolute |
| `accessTokenLifespan` | 300 | 5 minutes; clients refresh |

Short access tokens plus refresh are the session. Do not lengthen the access
token past 900 seconds. `offline_access` is not a default scope; a refresh
inside this SSO session is what lasts the work day.

Cursor `needsGrant` is Cursor asking the user to approve the MCP server. It
is not this timeout. Changing these three fields does not suppress it.

Tenant realms (`client-<slug>`) do not inherit the hub numbers. The Job sends
a timeout field for a tenant only when that `tenantRealms[]` entry sets it.
Otherwise Keycloak keeps the value it already has (the server default, until
something else changes it).

## After the chart syncs

The hub Application's Sync hook `Job/keycloak-realm-bootstrap` (wave 4,
`hook-delete-policy: BeforeHookCreation`) runs on the next sync. The Job
annotation `checksum/realm-bootstrap` is the sha256 of the bootstrap
ConfigMap, so a timeout change changes the Job spec and Argo recreates the
hook.

The Job log line for the hub realm is:

```text
realm hub session {"ssoSessionIdleTimeout":43200,"ssoSessionMaxLifespan":86400,"accessTokenLifespan":300}
```

Key order in that line follows the bootstrap script. The three numbers are the check.

## Verify with the Keycloak admin API

From a machine that can reach the in-cluster Service (a debug pod in
`platform`, or a port-forward). The serving URL is the one the bootstrap Job
uses: `http://keycloak-http.platform.svc.cluster.local:80`. The admin
password is `Secret/keycloak-admin` key `password`. Do not print it.

```bash
NS=platform
KC_URL=http://keycloak-http.${NS}.svc.cluster.local:80
USER=$(kubectl -n "$NS" get secret keycloak-admin -o jsonpath='{.data.username}' | base64 -d)
PASS=$(kubectl -n "$NS" get secret keycloak-admin -o jsonpath='{.data.password}' | base64 -d)
TOKEN=$(curl -fsS -X POST "$KC_URL/realms/master/protocol/openid-connect/token" \
  -d grant_type=password -d client_id=admin-cli \
  --data-urlencode "username=$USER" --data-urlencode "password=$PASS" \
  | jq -r '.access_token // empty')
[ -n "$TOKEN" ]
curl -fsS -H "Authorization: Bearer $TOKEN" "$KC_URL/admin/realms/hub" \
  | jq '{accessTokenLifespan, ssoSessionIdleTimeout, ssoSessionMaxLifespan, clientSessionIdleTimeout, clientSessionMaxLifespan}'
unset PASS TOKEN
```

Expect:

```json
{
  "accessTokenLifespan": 300,
  "ssoSessionIdleTimeout": 43200,
  "ssoSessionMaxLifespan": 86400,
  "clientSessionIdleTimeout": 0,
  "clientSessionMaxLifespan": 0
}
```

`clientSessionIdleTimeout` and `clientSessionMaxLifespan` of 0 mean "inherit
the SSO session". This chart does not set them. A non-zero client session
shorter than the SSO session would still end refresh tokens early; that would
be a follow-up, not these three fields.

Outside the cluster, `kubectl -n platform port-forward svc/keycloak-http 8080:80`
and use `KC_URL=http://127.0.0.1:8080` with the same token request.
