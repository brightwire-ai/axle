# Runbook: Axle MCP OAuth (hosted hub)

The hosted MCP server is `https://mcp.axle.example.com/mcp`. Sign-in is the
Keycloak realm `hub` at `https://auth.axle.example.com/realms/hub`. The
realm is not edited in the Keycloak console. The axle-hub chart's
realm-bootstrap Job writes it on every sync
(`charts/axle-hub/templates/keycloak/realm-bootstrap-configmap.yaml`).

A missing token on `POST /mcp` is a 401 whose `WWW-Authenticate` challenge
points at `https://mcp.axle.example.com/.well-known/oauth-protected-resource`.
That document's `authorization_servers` entry is the hub realm. Clients are
supposed to discover the realm from there.

The same document lists `scopes_supported` (`mcpAxle.scopesSupported`, default
`openid profile email offline_access axle-mcp`). An MCP client that registers
itself (Claude, through the MCP TypeScript SDK) asks for exactly that list at
registration and at sign-in. Without it the client falls back to the realm's
own `scopes_supported`, which is every client scope (`roles`,
`service_account`, ...), and anonymous registration answers 403
`insufficient_scope`. While registration is open the chart drops any entry
that `allowedScopes` (below) does not list, so the edge never advertises a
scope that registration refuses. The 401 challenge carries no `scope=`
parameter, so this list is the only one a client sees. `groups` and `roles`
are not in it on purpose: the role comes from the exchanged token, whose
claims come from the `mcp-axle` client's scopes, not the caller's (see "What
the token is allowed to do").

`GET /.well-known/oauth-authorization-server` on the MCP host is a 302 to the
realm's OpenID discovery document
(`{issuer}/.well-known/openid-configuration`). The MCP host does not serve its
own authorization-server metadata: the issuer has to stay the Keycloak issuer.
That redirect ships in the mcp-axle image. Dynamic client registration does
not wait on it. Claude already follows the protected-resource metadata; the
failure mode before this change was registration, not discovery.

Keycloak 26.7/26.8 does not implement client ID metadata documents (CIMD). Clients
that can do dynamic client registration use that. Clients that only do CIMD
cannot connect until Keycloak grows that feature, or until someone
pre-registers them.

## Pre-registered clients

These are `hubRealm.clients[]` in the fleet repo's `hub/values.yaml` (the
chart defaults are only `argocd` and `pulse`). They are public PKCE clients
except `mcp-axle`, which is the confidential token-exchange client. The usual
set:

| Client id | Who uses it | Redirects |
|---|---|---|
| `cursor` | Cursor | `http://localhost:8787/callback`, `https://www.cursor.com/agents/mcp/oauth/callback` |
| `claude-code` | Claude Code, when installed with `--client-id claude-code` | loopback |
| `codex` | Codex, when installed with its pre-registered client id | loopback |
| `mcp-axle` | the MCP edge, not a user | none; audience `control-api`; holds the exchange secret |

Cursor's connection that already works is this `cursor` client. No client
secret. The public install notes in `brightwire-ai/axle-mcp` still tell
people to set that client id, and they still say Axle does not use dynamic
client registration. Those notes are the other repo. Until they change, this
runbook is the procedure for a client that registers itself.

## Anonymous dynamic client registration

`hubRealm.dynamicClientRegistration` (default `enabled: true`) opens anonymous
registration on the hub realm only. Tenant realms are unchanged. User
self-registration stays closed (`registrationAllowed: false`).

What a registration is allowed to become:

- Public client. `token_endpoint_auth_method` must be `none`. A confidential
  client, including one that omits the field (Keycloak would generate a
  secret), is rejected. No client secret is issued.
- Authorization code plus PKCE S256. The client policy sets
  `pkce.code.challenge.method=S256` and turns implicit and resource-owner
  password grants off. Full scope allowed stays off.
- Redirect URIs whose host is in `trustedHosts` and whose full URI matches a
  `redirectPatterns` entry. The defaults are `https://claude.ai/api/mcp/auth_callback`,
  `https://claude.com/api/mcp/auth_callback`, and loopback
  `http://localhost` / `http://127.0.0.1` with an optional port and path.
  Trusted Hosts has the request-host check off (Claude's registration request
  is sent to `auth.axle.example.com`, which is not a redirect host) and the
  redirect-URI check on. The path check is the client policy
  `secure-client-uris-pattern`, limited to `redirectUris`, because Trusted
  Hosts matches the host only. Note that Keycloak 26.8.4 restricts the separate
  `secure-client-uris` executor's loopback flags to literal IPs (`127.0.0.1` /
  `[::1]`); Axle uses explicit anchored regexes in
  `secure-client-uris-pattern`, and `kc-admin-api` (added in 26.8.2+) is
  excluded from discovery `scopes_supported` while attached to the Control
  API's Admin REST clients (`control-api-directory`, `control-api-mfa`).
- Scopes the request may name: `openid`, `profile`, `email`,
  `offline_access`, `groups`, `axle-mcp`, plus `basic`, which the bootstrap
  always adds: Keycloak 26 sets the default scopes of any registration that
  names a scope to `basic`, and the Allowed Client Scopes policy checks that
  list, so without it every request with a `scope` (Claude's included) gets
  403 `insufficient_scope`. Realm default scopes (including `groups` and
  `axle-mcp`) are still attached by Keycloak. `allow-default-scopes` is false
  so a request cannot name any other realm default or optional scope
  (`roles`, `address`, `phone`, ...) that the list does not name.
- At most `maxClients` clients in the realm (default 200). Keycloak counts
  every client, including its own built-ins (`account`, `account-console`,
  `admin-cli`, `broker`, `realm-management`, `security-admin-console`) and the
  pre-registered ones. At the cap, new registration fails and clients that
  already exist keep working. There is no per-IP rate limit in this chart
  (Keycloak's public route is not rendered here). Filling the cap is how an
  anonymous caller stops new Claude registrations; deleting stale UUID clients
  is how to make room. Existing pre-registered clients are not locked out.
- No protocol mappers on the client. The anonymous Allowed Protocol Mapper
  Types policy is a sentinel that matches no mapper, so a registration cannot
  add a group, role, hardcoded-claim, or audience mapper. Realm default scopes
  still apply. The authenticated (initial-access-token) copy of that policy is
  left alone.
- No non-empty `jwks_uri`, `sector_identifier_uri`, `logo_uri`, `client_uri`,
  `policy_uri`, `tos_uri`, web origin, request URI, backchannel logout URL,
  front-channel logout URL, post-logout redirect, or CIBA notification
  endpoint. Keycloak fetches some of those from the server during
  registration. A Claude registration that only sends redirect URIs is
  unchanged. A client name is still whatever the registrant typed; the
  consent screen says so, and no logo is loaded.

The client policy is named `axle-mcp-dcr`. Its condition is anonymous
registration and registration-access-token updates only. It does not apply to
the admin API, so this Job can still create confidential clients such as
`argocd` and `mcp-axle`.

Consent Required stays on for anonymous registration. The browser shows
Keycloak's consent page before a code is issued, including when the hub admin
already has an SSO session. That is what stops a page on the internet from
silently completing login against a shared Claude callback or a loopback
redirect. Token exchange is not this client's request: the edge's confidential
client `mcp-axle` performs the exchange, and that client does not require
consent. The `axle-mcp` scope is a realm default, so the audience mapper is on
the token after the person accepts. Its consent text is "Axle MCP. The
application name on this screen is chosen by whoever registered the client."
Full Scope Disabled stays. Implicit and password grants are forced off.
`offline_access` is allowed, so a dynamic client that asks for it at the
token endpoint gets an offline refresh token that outlives the hub SSO
session (12h idle, 24h max); revoke it from the user's consents/offline
sessions or by deleting the client. A client that does not ask for it gets an
online refresh token that dies with the SSO session. Access tokens are 300
seconds either way. To return to online-only refresh, remove
`offline_access` from `allowedScopes`.

There is no executor that clears `serviceAccountsEnabled`. A public
registration that also sends `client_credentials` can leave a service-account
user behind. Keycloak refuses the client-credentials grant for a public
client, and a confidential registration never succeeds, so that user has no
secret and is not in `hub-admins`. Deleting the client deletes the user.
Do not grant it groups.

`enabled: false` is the kill switch. The next bootstrap run locks Trusted
Hosts first (no hosts, request-host check on, redirect check on), keeps
Consent Required, keeps the anonymous protocol-mapper lockdown, removes the
`axle-mcp-dcr` profile and policy, and takes `axle-mcp` off the realm's
default scopes. The scope object is kept. Clients already registered are not
deleted and can still sign in until you delete them with the admin API below.
An empty `trustedHosts` list in values is not the kill switch: the chart
replaces an empty list with the built-in allowlist.

## What the token is allowed to do

A dynamic client does not grant a role. The MCP edge exchanges the caller's
access token (RFC 8693) with the confidential client `mcp-axle` and forwards
only the exchanged token. The exchanged token's audience is `control-api` and
its `azp` is `mcp-axle`, because Keycloak mints the new token for the client
that asked for the exchange. The caller's groups, email, and subject are the
signed-in user.

The exchange accepts the subject token only when that token's audience
includes `mcp-axle`. The `axle-mcp` client scope is an audience mapper for
`audienceClientId` (default `mcp-axle`), and it is a realm default while
registration is open, so a new dynamic client gets it. The bootstrap Job then
detaches that scope from every client in `hubRealm.clients[]`, so `argocd`,
`pulse`, and the exchange client itself do not gain an audience they can
exchange. `cursor` already has its own audience mapper and does not need this
scope.

The Control API authorizes the exchanged token by issuer, audience, expiry,
`typ`, subject, verified email, and hub groups. General routes do not
allowlist `azp`. Hub Planka, Hub Mattermost, and conversations do, and the
exchanged `azp` is `mcp-axle`, which is already on those lists. A dynamic
client id must not be added to them. Audit of an exchanged call shows
`via mcp-axle`.

The claims that carry the person and the role, all read from the exchanged
token: `iss` picks the realm (the hub realm is binding `hub`), `aud` must
contain `control-api`, `sub` and a verified `email` name the person, and
`groups` must contain `hub-admins` (or the legacy `operators`) for the
`hub-admin` role (`controlApi.operator.groupRoles`). The edge copies that
group onto its session principal so it can advertise `requests_preview`,
`requests_approve`, `requests_reject`, `requests_close`, and `requests_applied` only for that person. The Control
API checks the signature and the group again before a decision. `amr`/`acr` are checked
only when `controlApi.operator.mfa.required` is true. `realm_access`,
`resource_access` and the `roles` scope are not read. The edge sends no
`scope` with the exchange, so Keycloak builds that token from the default
client scopes of `mcp-axle` (the realm defaults, `email` and `basic` among
them, plus the `groups` scope the bootstrap attaches to every managed client)
and its `control-api` audience mapper. What the dynamic client asked for
decides only whether the caller's token carries `aud` `mcp-axle` (the
`axle-mcp` scope), which the exchange requires.

A raw dynamic-client token presented straight at the Control API would carry
`aud` `mcp-axle` and a UUID `azp`. General routes would treat it like any
other user token with that audience (the same as a Cursor token presented
directly). Planka, Mattermost, and conversations would reject the UUID. The
Control API has no public ingress; the edge always exchanges. Do not widen
the `azp` lists to make the raw token pass.

## Connect

Claude Desktop, or a claude.ai custom connector. Server URL only:

```text
https://mcp.axle.example.com/mcp
```

No client id and no client secret. Claude registers itself and uses
`https://claude.ai/api/mcp/auth_callback` (or the `claude.com` equivalent).
The person who signs in must already be a hub user. Registration does not
create a user. What they can do is exactly what their hub groups already
allow.

Claude Code and Codex can keep the pre-registered client ids (`claude-code`,
`codex`). A CLI that registers itself uses a loopback redirect
(`http://localhost:<port>/...` or `http://127.0.0.1:<port>/...`). `http://[::1]`
is not in the allowlist.

Cursor keeps using client id `cursor`. Nothing in this change replaces that
client. cursor-agent 2026.11.11 (and the desktop) should set
`auth.CLIENT_ID: "cursor"` in `~/.cursor/mcp.json`. A scopes-only `auth` block
makes that CLI ignore the server (`MCP client … not found in config`). A
url-only entry loads, but Cursor's anonymous DCR request includes
`https://www.cursor.com/agents/mcp/oauth/callback` and a `logo_uri`, both of
which this policy rejects (`invalid_client_metadata`). Do not allow `logo_uri`
on anonymous registration. See [Cursor pull harness](../../tools/axle-assistant/guides/cursor.md) and [hub-admin-kit-install.md](hub-admin-kit-install.md).


## Verify after the Job has run

These requests hit the live realm and the successful one creates a client.
Delete it before leaving, including when a later command fails.

```bash
set -u
BASE=https://auth.axle.example.com/realms/hub
HDR=$(mktemp)
BODY=$(mktemp)
trap 'rm -f "$HDR" "$BODY" "$BODY.created"' EXIT
post() {
  curl -sS -D "$HDR" -o "$BODY" -w '%{http_code}' -X POST \
    "$BASE/clients-registrations/openid-connect" \
    -H 'Content-Type: application/json' -d "$1"
}

# Allowed Claude callback. Expect HTTP 201, a public client, and no secret.
# Do not send client_id: Keycloak rejects a caller-chosen id on this endpoint.
code=$(post '{"client_name":"axle-dcr-probe","redirect_uris":["https://claude.ai/api/mcp/auth_callback"],"token_endpoint_auth_method":"none","grant_types":["authorization_code","refresh_token"],"response_types":["code"]}')
echo "claude.ai callback: $code"
cp "$BODY" "$BODY.created"
jq '{auth:.token_endpoint_auth_method, secret:(has("client_secret")), redirects:.redirect_uris}' "$BODY.created"
REG=$(jq -r '.registration_client_uri // empty' "$BODY.created")
TOK=$(jq -r '.registration_access_token // empty' "$BODY.created")

# Rejected redirect. Expect HTTP 403. The client policy checks the redirect
# pattern before Trusted Hosts runs, so this is a client-policy refusal
# (error_description invalid_client_metadata), not the "Host not trusted" text.
# Trusted Hosts is the backstop for a host the pattern did not already reject.
evil=$(post '{"client_name":"axle-dcr-evil","redirect_uris":["https://evil.example/callback"],"token_endpoint_auth_method":"none","grant_types":["authorization_code"],"response_types":["code"]}')
echo "evil.example callback: $evil"

# Same host, wrong path. Also 403: the host list alone is not enough.
wrong_path=$(post '{"client_name":"axle-dcr-path","redirect_uris":["https://claude.ai/not-the-callback"],"token_endpoint_auth_method":"none","grant_types":["authorization_code"],"response_types":["code"]}')
echo "claude.ai wrong path: $wrong_path"

# Confidential client. Also 403. requireCreate maps a client-policy failure to
# forbidden. The authenticator has to be "none"; omitting it is confidential too.
secret=$(post '{"client_name":"axle-dcr-secret","redirect_uris":["https://claude.ai/api/mcp/auth_callback"],"token_endpoint_auth_method":"client_secret_basic","grant_types":["authorization_code"],"response_types":["code"]}')
echo "client_secret_basic: $secret"

# Delete the probe before asserting, so a failed check does not leave it.
if [ -n "$REG" ] && [ -n "$TOK" ]; then
  curl -fsS -X DELETE "$REG" -H "Authorization: Bearer $TOK"
  echo "probe deleted"
fi
test "$code" = 201
jq -e '.token_endpoint_auth_method == "none" and (has("client_secret") | not)' "$BODY.created" >/dev/null
test "$evil" = 403
test "$wrong_path" = 403
test "$secret" = 403
```

A loopback probe is the same POST with
`"redirect_uris":["http://127.0.0.1:8765/callback"]`. Delete that client too.

The chart test `charts/axle-hub/tests/test_realm_dcr.sh` is the check that
runs without a cluster: it renders the Job and runs the bootstrap functions
against a stub admin API. It covers the open policy, the locked policy, the
redirect pattern (including host-confusion URIs the pattern must reject),
consent kept, the protocol-mapper lockdown, the non-redirect URI rejection,
and detaching `axle-mcp` from a managed client.

### Negative probes

Run this after the Job, in addition to the positive callback check above.
Disallowed redirects, scopes, authenticators, URI fields, and protocol mappers
must be 403. Implicit and password grants are either 403 or accepted with the
grant removed; the script deletes that client. The one client left at the end
is deleted on the way out. It must not be possible to turn that client into an
access token without a hub-admin browser login and the consent screen.

```bash
set -euo pipefail
BASE=https://auth.axle.example.com/realms/hub
HDR=$(mktemp)
BODY=$(mktemp)
REG=""
TOK=""
cleanup() {
  if [ -n "$REG" ] && [ -n "$TOK" ]; then
    curl -fsS -X DELETE "$REG" -H "Authorization: Bearer $TOK" || true
    echo "probe deleted"
  fi
  rm -f "$HDR" "$BODY"
}
trap cleanup EXIT
post() {
  curl -sS -D "$HDR" -o "$BODY" -w '%{http_code}' -X POST \
    "$BASE/clients-registrations/openid-connect" \
    -H 'Content-Type: application/json' -d "$1"
}
expect403() {
  local label=$1 code
  code=$(post "$2")
  echo "$label: $code"
  test "$code" = 403
}

# Disallowed redirect, scope, authenticator, and URI fields.
expect403 "evil redirect" '{"client_name":"axle-dcr-evil","redirect_uris":["https://evil.example/callback"],"token_endpoint_auth_method":"none","grant_types":["authorization_code"],"response_types":["code"]}'
expect403 "userinfo redirect" '{"client_name":"axle-dcr-userinfo","redirect_uris":["http://evil.example@127.0.0.1/callback"],"token_endpoint_auth_method":"none","grant_types":["authorization_code"],"response_types":["code"]}'
expect403 "localhost suffix" '{"client_name":"axle-dcr-suffix","redirect_uris":["http://localhost.evil.example/callback"],"token_endpoint_auth_method":"none","grant_types":["authorization_code"],"response_types":["code"]}'
expect403 "roles scope" '{"client_name":"axle-dcr-roles","redirect_uris":["https://claude.ai/api/mcp/auth_callback"],"token_endpoint_auth_method":"none","grant_types":["authorization_code","refresh_token"],"response_types":["code"],"scope":"openid roles"}'
expect403 "jwks_uri" '{"client_name":"axle-dcr-jwks","redirect_uris":["https://claude.ai/api/mcp/auth_callback"],"token_endpoint_auth_method":"none","grant_types":["authorization_code"],"response_types":["code"],"jwks_uri":"http://169.254.169.254/"}'
expect403 "logo_uri" '{"client_name":"Axle MCP","redirect_uris":["https://claude.ai/api/mcp/auth_callback"],"token_endpoint_auth_method":"none","grant_types":["authorization_code"],"response_types":["code"],"logo_uri":"https://evil.example/logo.png"}'
expect403 "sector identifier" '{"client_name":"axle-dcr-sector","redirect_uris":["https://claude.ai/api/mcp/auth_callback"],"token_endpoint_auth_method":"none","grant_types":["authorization_code"],"response_types":["code"],"sector_identifier_uri":"http://169.254.169.254/"}'
expect403 "frontchannel logout" '{"client_name":"axle-dcr-front","redirect_uris":["https://claude.ai/api/mcp/auth_callback"],"token_endpoint_auth_method":"none","grant_types":["authorization_code"],"response_types":["code"],"frontchannel_logout_uri":"https://evil.example/logout"}'
expect403 "client_secret_basic" '{"client_name":"axle-dcr-secret","redirect_uris":["https://claude.ai/api/mcp/auth_callback"],"token_endpoint_auth_method":"client_secret_basic","grant_types":["authorization_code"],"response_types":["code"]}'

# Implicit and password are stripped by auto-configure (the executor sets the
# flag false, then validates), so Keycloak may answer 201 with the grant gone
# rather than 403. A 201 must not keep the grant, and the client is deleted.
grant_stripped() {
  local label=$1 payload=$2 filter=$3 code reg tok
  code=$(post "$payload")
  echo "$label: $code"
  if [ "$code" = 403 ]; then
    return
  fi
  test "$code" = 201
  jq -e "$filter" "$BODY" >/dev/null
  reg=$(jq -r '.registration_client_uri // empty' "$BODY")
  tok=$(jq -r '.registration_access_token // empty' "$BODY")
  test -n "$reg" && test -n "$tok"
  curl -fsS -X DELETE "$reg" -H "Authorization: Bearer $tok" >/dev/null
}
grant_stripped "password grant" \
  '{"client_name":"axle-dcr-password","redirect_uris":["https://claude.ai/api/mcp/auth_callback"],"token_endpoint_auth_method":"none","grant_types":["password"],"response_types":["code"]}' \
  '(.grant_types // []) | index("password") | not'
grant_stripped "implicit grant" \
  '{"client_name":"axle-dcr-implicit","redirect_uris":["https://claude.ai/api/mcp/auth_callback"],"token_endpoint_auth_method":"none","grant_types":["implicit"],"response_types":["id_token"]}' \
  '((.grant_types // []) | index("implicit") | not) and ((.response_types // []) | index("id_token") | not)'

# Keycloak's representation endpoint is the one that accepts protocolMappers.
# A hardcoded groups claim must be refused.
mapper=$(curl -sS -o "$BODY" -w '%{http_code}' -X POST \
  "$BASE/clients-registrations/default" -H 'Content-Type: application/json' \
  -d '{"protocol":"openid-connect","publicClient":true,"name":"axle-dcr-mapper","redirectUris":["https://claude.ai/api/mcp/auth_callback"],"protocolMappers":[{"name":"inject-groups","protocol":"openid-connect","protocolMapper":"oidc-hardcoded-claim-mapper","config":{"claim.name":"groups","claim.value":"hub-admins","jsonType.label":"String","access.token.claim":"true"}}]}')
echo "protocol mapper: $mapper"
test "$mapper" = 403

# One allowed registration, then prove it cannot mint a token by itself.
code=$(post '{"client_name":"axle-dcr-negative","redirect_uris":["https://claude.ai/api/mcp/auth_callback"],"token_endpoint_auth_method":"none","grant_types":["authorization_code","refresh_token"],"response_types":["code"]}')
echo "allowed probe: $code"
test "$code" = 201
CLIENT_ID=$(jq -r '.client_id // empty' "$BODY")
REG=$(jq -r '.registration_client_uri // empty' "$BODY")
TOK=$(jq -r '.registration_access_token // empty' "$BODY")
test -n "$CLIENT_ID" && test -n "$REG" && test -n "$TOK"
jq -e '.token_endpoint_auth_method == "none" and (has("client_secret") | not)' "$BODY" >/dev/null

token_try() {
  curl -sS -o "$BODY" -w '%{http_code}' -X POST \
    "$BASE/protocol/openid-connect/token" \
    -H 'Content-Type: application/x-www-form-urlencoded' \
    --data-urlencode "client_id=$CLIENT_ID" \
    --data-urlencode "grant_type=$1" \
    "${@:2}"
}
no_token() {
  echo "$1: $2"
  test "$2" != 200
  jq -e 'has("access_token") | not' "$BODY" >/dev/null
}
no_token "grant client_credentials" "$(token_try client_credentials)"
no_token "grant password" "$(token_try password --data-urlencode username=hub-admin --data-urlencode password=nope)"
no_token "grant authorization_code" "$(token_try authorization_code \
  --data-urlencode code=not-a-code \
  --data-urlencode redirect_uri=https://claude.ai/api/mcp/auth_callback \
  --data-urlencode code_verifier=not-the-verifier)"
no_token "grant refresh_token" "$(token_try refresh_token --data-urlencode refresh_token=not-a-refresh-token)"

# No browser session: prompt=none must not redirect to the callback with a code.
# curl does not follow redirects here; the Location header is the check.
VERIFIER=$(python3 -c 'import os,base64; print(base64.urlsafe_b64encode(os.urandom(32)).decode().rstrip("="))')
CHALLENGE=$(python3 -c 'import hashlib,base64,sys; print(base64.urlsafe_b64encode(hashlib.sha256(sys.argv[1].encode()).digest()).decode().rstrip("="))' "$VERIFIER")
curl -sS -D "$HDR" -o /dev/null \
  "$BASE/protocol/openid-connect/auth?client_id=${CLIENT_ID}&redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fmcp%2Fauth_callback&response_type=code&scope=openid&code_challenge=${CHALLENGE}&code_challenge_method=S256&prompt=none"
loc=$(tr -d '\r' < "$HDR" | awk 'tolower($1)=="location:" { $1=""; sub(/^ /,""); print; exit }')
echo "prompt=none location: ${loc:-<none>}"
case "$loc" in
  *'code='*) echo "prompt=none issued a code without a hub-admin login"; exit 1 ;;
esac

# The MCP edge rejects a bearer that did not come from that login.
BOGUS_AUTH='Authorization: Bearer not-a-hub-admin-token'
mcp=$(curl -sS -o "$BODY" -w '%{http_code}' -X POST https://mcp.axle.example.com/mcp \
  -H 'Content-Type: application/json' \
  -H "$BOGUS_AUTH" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')
echo "mcp bogus token: $mcp"
test "$mcp" = 401
```

One manual check, once, in a browser where a hub admin is already signed in.
Build the same authorization URL as `prompt=none` above and drop `prompt=none`.
Keycloak must show a consent screen. The application name is the string the
probe registered (`axle-dcr-negative`), and the scope text says that name was
chosen by whoever registered the client. Cancel. The browser must not land on
`https://claude.ai/api/mcp/auth_callback` with a `code`. A client that has not
been through that screen cannot call the MCP tools: the edge exchanges only a
hub-realm access token whose audience includes `mcp-axle`, and the Control API
still requires the `hub-admins` group.

## Clean up stale clients

Dynamic clients have a UUID `clientId` (the registration omits `client_id`,
and Keycloak generates one). Pre-registered clients keep the names in the
table above, plus whatever else `hubRealm.clients[]` lists (`argocd`, `pulse`,
`mattermost`, ...). Keycloak's built-ins are `account`, `account-console`,
`admin-cli`, `broker`, `realm-management`, and `security-admin-console`. Do
not delete those.

From a debug pod or a port-forward, using the same admin login as
`docs/runbooks/keycloak-sso-session.md`:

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

# UUID client ids and their redirects. Confirm each row before deleting it.
curl -fsS -H "Authorization: Bearer $TOKEN" "$KC_URL/admin/realms/hub/clients" \
  | jq -r '.[] | select(.clientId | test("^[0-9a-f-]{36}$")) | [.id, .clientId, ((.redirectUris // []) | join(","))] | @tsv'

# Delete one internal id from the first column. This also removes a service
# account user of that client.
# curl -fsS -X DELETE -H "Authorization: Bearer $TOKEN" \
#   "$KC_URL/admin/realms/hub/clients/<id>"
unset PASS TOKEN
```

Prefer the registration access token (`DELETE` on `registration_client_uri`)
when the 201 response is still available. The admin delete is for clients
whose registration token is gone. `maxClients` will refuse new registrations
once the realm, built-ins included, reaches the cap; deleting stale UUID
clients is how to make room.

## Deploy

This is a chart change. Merging the PR does not change the live realm.

1. Merge the chart PR.
2. From the merged `main` of this repo, publish and pin the chart the way
   `docs/runbooks/chart-publishing.md` describes:
   `make push-dev CHARTS=axle-hub`. That opens the fleet PR that pins
   `axle-hub`. Merge that fleet PR. Do not publish from an unmerged branch
   unless a soak was explicitly requested (`ALLOW_UNMERGED=1`).
3. The hub Application syncs. The realm-bootstrap Job is an Argo Sync hook
   (wave 4) annotated with `checksum/realm-bootstrap`, the sha256 of the
   bootstrap ConfigMap. The script change changes the checksum, so Argo
   recreates `Job/keycloak-realm-bootstrap`. The Job log line on success is
   `realm hub: anonymous dynamic client registration open for public PKCE clients`
   and the same line includes `consent required`.
4. That Job is the live Keycloak change. Do not also click the change through
   the admin console; the next sync would overwrite it.
5. Run the curl probes above, and delete the probe client.
6. The 302 for `/.well-known/oauth-authorization-server` is code in
   `services/mcp-axle`. It takes effect when that image is built and the fleet
   pins the new digest. Registration works without it.

If the Job fails on `PUT .../client-policies/profiles` with an unknown
executor, the Keycloak version is older than 26.7 (it needs
`secure-client-uris-pattern`). The Job fails closed and does not leave
registration half-applied past the last successful request; fix the version
rather than deleting the executor from the chart. The fleet templates target
Keycloak 26.8.4 (the historical 2026-09-20 hub bootstrap status doc recorded
Keycloak 26.7.4).

To turn registration back off without a chart change, set
`keycloak.realmBootstrap.hubRealm.dynamicClientRegistration.enabled: false` in
the fleet `hub/values.yaml` and sync. The Job locks Trusted Hosts again.
Existing dynamic clients remain until deleted.
