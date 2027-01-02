{{/*
Chart name.
*/}}
{{- define "axle-hub.name" -}}
{{- .Values.namePrefix | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels.
*/}}
{{- define "axle-hub.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
axle.dev/layer: core
{{- end }}

{{/*
Public Keycloak hostname: keycloak.hostname, else auth.<domain>.
*/}}
{{- define "axle-hub.keycloakHostname" -}}
{{- if .Values.keycloak.hostname }}{{ .Values.keycloak.hostname }}{{ else if .Values.domain }}auth.{{ .Values.domain }}{{ end }}
{{- end }}

{{/*
In-cluster Keycloak base URL (serving port).
*/}}
{{- define "axle-hub.keycloakUrl" -}}
{{- $k := .Values.keycloak }}
{{- if $k.realmBootstrap.url }}{{ $k.realmBootstrap.url }}{{ else }}http://{{ $k.service.name }}.{{ .Values.platform.namespace }}.svc.cluster.local:{{ $k.service.httpPort }}{{ end }}
{{- end }}

{{/*
In-cluster Keycloak management URL (health).
*/}}
{{- define "axle-hub.keycloakManagementUrl" -}}
{{- $k := .Values.keycloak }}
{{- if $k.realmBootstrap.managementUrl }}{{ $k.realmBootstrap.managementUrl }}{{ else }}http://{{ $k.service.name }}.{{ .Values.platform.namespace }}.svc.cluster.local:{{ $k.service.managementPort }}{{ end }}
{{- end }}

{{/*
"true" when Keycloak serves its public hostname inside the cluster over TLS (plan unit A9): keycloak.tls.enabled,
else cloud.provider azure. Renders the Certificate and the in-cluster ingress rule on httpsContainerPort.
*/}}
{{- define "axle-hub.keycloakTls" -}}
{{- $t := .Values.keycloak.tls.enabled -}}
{{- if kindIs "invalid" $t }}{{ $t = eq (.Values.cloud.provider | default "gcp") "azure" }}{{ end -}}
{{- if and $t .Values.keycloak.enabled }}true{{ end -}}
{{- end }}

{{/*
"true" when a caller outside the platform namespace reaches Keycloak in-cluster (split-horizon DNS, plan unit A9)
instead of through the edge CIDRs. Context: {root: $, value: <the caller's inCluster value, null = default>};
null: cloud.provider azure.
*/}}
{{- define "axle-hub.keycloakInCluster" -}}
{{- $v := .value -}}
{{- if kindIs "invalid" $v }}{{ $v = eq (.root.Values.cloud.provider | default "gcp") "azure" }}{{ end -}}
{{- if $v }}true{{ end -}}
{{- end }}

{{/*
Hub Chat Service port for Keycloak back-channel logout. Defaults to 8080, the
modules/open-webui openWebui.port default. When the chat Service uses another
port, set both openWebui.port and assistantQueue.doors.openwebui.port to that
same value.
*/}}
{{- define "axle-hub.hubChatPort" -}}
{{- $owDoor := (((.Values.assistantQueue).doors) | default dict).openwebui | default dict -}}
{{- $owDoor.port | default 8080 -}}
{{- end }}

{{/*
"true" when a hub-realm broker needs the realm-bootstrap pieces added in plan unit A9 (Entra hub realm):
firstBrokerLogin auto-create or a groupClaim (OpenID Connect broker, group mapper). bootstrap.sh carries those
functions only then, so a hub without them renders the script unchanged.
*/}}
{{- define "axle-hub.hubBrokerExtras" -}}
{{- range (.Values.keycloak.realmBootstrap.hubRealm.identityProviders | default list) }}
{{- if or (eq (toString .firstBrokerLogin) "auto-create") .groupClaim }}true{{ end }}
{{- end }}
{{- end }}

{{/*
Anonymous dynamic client registration for the hub realm. Returned as JSON.
Empty lists are the built-in allowlist: disable with enabled=false, not with
an empty host list. Hosts are names only (no scheme, port, or wildcard).
Redirect patterns are anchored regexes matched against redirect URIs.
*/}}
{{- define "axle-hub.dynamicClientRegistration" -}}
{{- $src := .Values.keycloak.realmBootstrap.hubRealm.dynamicClientRegistration | default dict -}}
{{- $enabled := true -}}
{{- if hasKey $src "enabled" -}}{{- $enabled = $src.enabled -}}{{- end -}}
{{- $aud := $src.audienceClientId | default "mcp-axle" -}}
{{- if not (regexMatch "^[a-z0-9]([-a-z0-9]*[a-z0-9])?$" $aud) -}}
{{- fail (printf "hubRealm.dynamicClientRegistration.audienceClientId must be a DNS label (got %q)" $aud) -}}
{{- end -}}
{{- $max := $src.maxClients | default 200 -}}
{{- if not (or (kindIs "float64" $max) (kindIs "int" $max) (kindIs "int64" $max)) -}}
{{- fail (printf "hubRealm.dynamicClientRegistration.maxClients must be an integer (got %v)" $max) -}}
{{- end -}}
{{- if ne (float64 $max) (float64 (int $max)) -}}
{{- fail (printf "hubRealm.dynamicClientRegistration.maxClients must be a whole number (got %v)" $max) -}}
{{- end -}}
{{- if or (lt (int $max) 1) (gt (int $max) 2000) -}}
{{- fail (printf "hubRealm.dynamicClientRegistration.maxClients must be between 1 and 2000 (got %v)" $max) -}}
{{- end -}}
{{- $hosts := $src.trustedHosts | default (list "claude.ai" "claude.com" "localhost" "127.0.0.1") -}}
{{- $patterns := $src.redirectPatterns | default (list "^https://claude\\.ai/api/mcp/auth_callback$" "^https://claude\\.com/api/mcp/auth_callback$" "^http://localhost(:[0-9]{1,5})?(/.*)?$" "^http://127\\.0\\.0\\.1(:[0-9]{1,5})?(/.*)?$") -}}
{{- $scopes := $src.allowedScopes | default (list "openid" "profile" "email" "offline_access" "groups" "axle-mcp") -}}
{{- if $enabled -}}
{{- if or (lt (len $hosts) 1) (lt (len $patterns) 1) (lt (len $scopes) 1) -}}
{{- fail "hubRealm.dynamicClientRegistration enabled requires trustedHosts, redirectPatterns and allowedScopes" -}}
{{- end -}}
{{- end -}}
{{- range $hosts -}}
{{- if not (regexMatch "^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$" .) -}}
{{- fail (printf "hubRealm.dynamicClientRegistration.trustedHosts entry %q must be a hostname with no wildcard, scheme, or port" .) -}}
{{- end -}}
{{- end -}}
{{- range $patterns -}}
{{- if or (lt (len .) 1) (gt (len .) 300) -}}
{{- fail (printf "hubRealm.dynamicClientRegistration.redirectPatterns entry must be 1-300 characters (got %d)" (len .)) -}}
{{- end -}}
{{- if or (not (hasPrefix "^" .)) (not (hasSuffix "$" .)) -}}
{{- fail (printf "hubRealm.dynamicClientRegistration.redirectPatterns entry must be anchored with ^ and $ (got %q)" .) -}}
{{- end -}}
{{- end -}}
{{- range $scopes -}}
{{- if not (regexMatch "^[A-Za-z0-9._:-]{1,64}$" .) -}}
{{- fail (printf "hubRealm.dynamicClientRegistration.allowedScopes entry %q is not a client scope name" .) -}}
{{- end -}}
{{- end -}}
{{- dict "enabled" $enabled "audienceClientId" $aud "maxClients" (int $max) "trustedHosts" $hosts "redirectPatterns" $patterns "allowedScopes" $scopes "scopeName" "axle-mcp" | toJson -}}
{{- end }}

{{/*
Desired realm state for the bootstrap Job, as JSON.
*/}}
{{- define "axle-hub.realmsJson" -}}
{{- $rb := .Values.keycloak.realmBootstrap }}
{{- $hub := $rb.hubRealm }}
{{- $group := $hub.adminGroup | default (first .Values.admin.groups) }}
{{- $mfa := ternary $hub.mfaRequired .Values.admin.mfaRequired (not (kindIs "invalid" $hub.mfaRequired)) }}
{{- $users := list }}
{{- range ($hub.users | default list) }}
{{- $u := omit . "initialPasswordRemoteKey" }}
{{- if .initialPasswordRemoteKey }}{{ $u = merge $u (dict "passwordSecret" (include "axle-hub.userSecretName" .)) }}{{ end }}
{{- $users = append $users $u }}
{{- end }}
{{- $m := .Values.mail }}
{{- $mail := dict "enabled" $m.enabled "fromDisplayName" $m.fromDisplayName "starttls" $m.starttls "ssl" $m.ssl "resetPasswordAllowed" $m.keycloak.resetPasswordAllowed "verifyEmail" $m.keycloak.verifyEmail }}
{{- $idps := include "axle-hub.identityProviders" (dict "root" $ "label" "hubRealm" "list" ($hub.identityProviders | default list)) | fromJsonArray }}
{{- $login := $hub.browserLogin | default dict }}
{{- $mode := $login.mode | default "password" }}
{{- $loginIdp := $login.identityProvider | default "" }}
{{- if eq $mode "sso-only" }}
{{- $found := false }}
{{- range $idps }}{{ if and (eq .alias $loginIdp) .enabled }}{{ $found = true }}{{ end }}{{ end }}
{{- if not $found }}{{ fail (printf "hubRealm.browserLogin: mode sso-only needs identityProvider to name an enabled hubRealm.identityProviders alias (got %q)" $loginIdp) }}{{ end }}
{{- end }}
{{- $browserLogin := dict "mode" $mode "identityProvider" $loginIdp }}
{{- if not .Values.chat.enabled }}
{{- range ($hub.clients | default list) }}
{{- if eq .clientId $.Values.chat.oidc.clientId }}{{ fail (printf "keycloak.realmBootstrap.hubRealm.clients lists %s, the hub chat OIDC client, but chat.enabled is false (a Teams hub has no hub Mattermost; plan unit A11)" .clientId) }}{{ end }}
{{- end }}
{{- end }}
{{- if $hub.exclusiveUsers }}
{{- range $idps }}{{ if eq (toString .firstBrokerLogin) "auto-create" }}{{ fail (printf "hubRealm.exclusiveUsers would disable every user the auto-create broker %q signs up; keep exclusiveUsers false" .alias) }}{{ end }}{{ end }}
{{- end }}
{{- $hubSession := include "axle-hub.realmSession" (dict "label" "hubRealm" "realm" $hub) | fromJson }}
{{- $hubOut := dict "name" $hub.name "displayName" $hub.displayName "adminGroup" $group "groups" ($hub.groups | default list) "mfaRequired" $mfa "smtpFrom" ($hub.smtpFrom | default "") "clients" $hub.clients "responderClients" (include "axle-hub.responderClients" . | fromJsonArray) "users" $users "identityProviders" $idps "browserLogin" $browserLogin "exclusiveUsers" ($hub.exclusiveUsers | default false) }}
{{- if $hubSession }}{{ $hubOut = merge $hubOut $hubSession }}{{ end }}
{{- $dcr := include "axle-hub.dynamicClientRegistration" . | fromJson }}
{{- $hubOut = merge $hubOut (dict "dynamicClientRegistration" $dcr) }}
{{- dict "hubRealm" $hubOut "tenantRealms" (include "axle-hub.tenantRealms" . | fromJsonArray) "mail" $mail | toJson }}
{{- end }}

{{/*
SSO and access-token timeouts for one realm, as a JSON object.
Context: {label: values path, realm: the values object}.
A key that is absent or null is omitted. The bootstrap Job then leaves
Keycloak's current value alone, so tenant realms keep the server default
unless fleet sets the key. Present values are whole seconds inside the
bounds below (the template guard holds with schema validation skipped).
ssoSessionMaxLifespan must be at least ssoSessionIdleTimeout when both are set.
*/}}
{{- define "axle-hub.realmSession" -}}
{{- $label := .label -}}
{{- $src := .realm -}}
{{- $out := dict -}}
{{- $idle := $src.ssoSessionIdleTimeout -}}
{{- if not (kindIs "invalid" $idle) -}}
{{- if not (or (kindIs "float64" $idle) (kindIs "int" $idle) (kindIs "int64" $idle)) }}{{ fail (printf "%s.ssoSessionIdleTimeout must be an integer number of seconds" $label) }}{{ end -}}
{{- if ne (float64 $idle) (float64 (int $idle)) }}{{ fail (printf "%s.ssoSessionIdleTimeout must be a whole number of seconds (got %v)" $label $idle) }}{{ end -}}
{{- if or (lt (float64 $idle) 300.0) (gt (float64 $idle) 86400.0) }}{{ fail (printf "%s.ssoSessionIdleTimeout must be between 300 and 86400 seconds (got %v)" $label $idle) }}{{ end -}}
{{- $out = merge $out (dict "ssoSessionIdleTimeout" (int $idle)) -}}
{{- end -}}
{{- $max := $src.ssoSessionMaxLifespan -}}
{{- if not (kindIs "invalid" $max) -}}
{{- if not (or (kindIs "float64" $max) (kindIs "int" $max) (kindIs "int64" $max)) }}{{ fail (printf "%s.ssoSessionMaxLifespan must be an integer number of seconds" $label) }}{{ end -}}
{{- if ne (float64 $max) (float64 (int $max)) }}{{ fail (printf "%s.ssoSessionMaxLifespan must be a whole number of seconds (got %v)" $label $max) }}{{ end -}}
{{- if or (lt (float64 $max) 300.0) (gt (float64 $max) 86400.0) }}{{ fail (printf "%s.ssoSessionMaxLifespan must be between 300 and 86400 seconds (got %v)" $label $max) }}{{ end -}}
{{- $out = merge $out (dict "ssoSessionMaxLifespan" (int $max)) -}}
{{- end -}}
{{- $access := $src.accessTokenLifespan -}}
{{- if not (kindIs "invalid" $access) -}}
{{- if not (or (kindIs "float64" $access) (kindIs "int" $access) (kindIs "int64" $access)) }}{{ fail (printf "%s.accessTokenLifespan must be an integer number of seconds" $label) }}{{ end -}}
{{- if ne (float64 $access) (float64 (int $access)) }}{{ fail (printf "%s.accessTokenLifespan must be a whole number of seconds (got %v)" $label $access) }}{{ end -}}
{{- if or (lt (float64 $access) 60.0) (gt (float64 $access) 900.0) }}{{ fail (printf "%s.accessTokenLifespan must be between 60 and 900 seconds (got %v); short access tokens plus refresh is the session" $label $access) }}{{ end -}}
{{- $out = merge $out (dict "accessTokenLifespan" (int $access)) -}}
{{- end -}}
{{- if and (hasKey $out "ssoSessionIdleTimeout") (hasKey $out "ssoSessionMaxLifespan") -}}
{{- if lt (int (index $out "ssoSessionMaxLifespan")) (int (index $out "ssoSessionIdleTimeout")) }}{{ fail (printf "%s: ssoSessionMaxLifespan (%v) must be >= ssoSessionIdleTimeout (%v)" $label (index $out "ssoSessionMaxLifespan") (index $out "ssoSessionIdleTimeout")) }}{{ end -}}
{{- end -}}
{{- $out | toJson -}}
{{- end }}

{{/*
Identity providers of one realm normalised to objects (JSON list). Context:
{root: $, label: "<values path of the realm>", slug: "<tenant slug, tenant realms only>", list: identityProviders[]}.
google carries hostedDomain; microsoft carries tenantId, required and a GUID
(Keycloak's Microsoft broker falls back to the `common` endpoints without
it, and with the platform's multi-tenant Entra app that would let any
Microsoft account into the realm, so the render fails instead).
A tenant microsoft entry with dedicatedApp uses that realm's own Entra app:
credentialsSecret keycloak-microsoft-idp-<slug>, and does not need the shared
secretName. On the hub realm (no slug) dedicatedApp records that the shared
secretName holds the installation's own single-tenant hub-broker app (azure,
terraform modules/entra): same credentials, no per-slug Secret. dedicatedApp is
refused on any other provider.
firstBrokerLogin (default | existing-users-only | auto-create, the last on the
hub realm only) and postBrokerLogin (none | otp | mfa) pick the broker flows the Job
converges (README "Identity providers").
groupClaim {claim?, value, group} (hub realm, microsoft only) becomes
groupClaim {claim, value, group: "/<group>"} plus protocol oidc: the Job
brokers the entry as OpenID Connect against the tenant's v2.0 endpoints, since
only an ID token carries the claim (README "Entra hub realm").
*/}}
{{- define "axle-hub.identityProviders" -}}
{{- $idps := list }}
{{- $label := .label }}
{{- $root := .root }}
{{- $slug := .slug | default "" }}
{{- range .list }}
{{- $alias := .alias | default .providerId }}
{{- $fbl := .firstBrokerLogin | default "default" }}
{{- $pbl := .postBrokerLogin | default "none" }}
{{- if not (has $fbl (list "default" "existing-users-only" "auto-create")) }}{{ fail (printf "%s.identityProviders[%s]: firstBrokerLogin %q is not one of default, existing-users-only, auto-create" $label $alias $fbl) }}{{ end }}
{{- if and (eq $fbl "auto-create") $slug }}{{ fail (printf "%s.identityProviders[%s]: firstBrokerLogin auto-create is only valid on the hub realm" $label $alias) }}{{ end }}
{{- if not (has $pbl (list "none" "otp" "mfa")) }}{{ fail (printf "%s.identityProviders[%s]: postBrokerLogin %q is not one of none, otp, mfa" $label $alias $pbl) }}{{ end }}
{{- $idp := dict "alias" $alias "providerId" .providerId "enabled" (ternary .enabled true (not (kindIs "invalid" .enabled))) "trustEmail" (ternary .trustEmail true (not (kindIs "invalid" .trustEmail))) }}
{{- if ne $fbl "default" }}{{ $idp = merge $idp (dict "firstBrokerLogin" $fbl) }}{{ end }}
{{- if ne $pbl "none" }}{{ $idp = merge $idp (dict "postBrokerLogin" $pbl) }}{{ end }}
{{- if eq (toString .providerId) "microsoft" }}
{{- $tid := toString (required (printf "%s.identityProviders[%s]: providerId microsoft needs tenantId (the Entra tenant id, a GUID)" $label $alias) .tenantId) }}
{{- if not (regexMatch "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$" $tid) }}{{ fail (printf "%s.identityProviders[%s]: tenantId %q is not an Entra tenant id (GUID); common, organizations and domain names are refused" $label $alias $tid) }}{{ end }}
{{- if .hostedDomain }}{{ fail (printf "%s.identityProviders[%s]: hostedDomain is a google option; microsoft restricts sign-in with tenantId" $label $alias) }}{{ end }}
{{- if and .dedicatedApp $slug }}
{{- $idp = merge $idp (dict "tenantId" (lower $tid) "credentialsSecret" (printf "keycloak-microsoft-idp-%s" $slug)) }}
{{- else }}
{{- if not (dig "identityProviderCredentials" "microsoft" "secretName" "" $root.Values.keycloak.realmBootstrap) }}{{ fail (printf "%s.identityProviders[%s]: providerId microsoft needs keycloak.realmBootstrap.identityProviderCredentials.microsoft.secretName" $label $alias) }}{{ end }}
{{- $idp = merge $idp (dict "tenantId" (lower $tid)) }}
{{- end }}
{{- with .groupClaim }}
{{- if $slug }}{{ fail (printf "%s.identityProviders[%s]: groupClaim is only valid on the hub realm" $label $alias) }}{{ end }}
{{- $gc := . }}
{{- $claim := $gc.claim | default "groups" }}
{{- $value := toString (required (printf "%s.identityProviders[%s].groupClaim.value is required (the Entra group object id, Terraform output entra_hub_admins_group_object_id)" $label $alias) $gc.value) }}
{{- $group := trimPrefix "/" (toString (required (printf "%s.identityProviders[%s].groupClaim.group is required" $label $alias) $gc.group)) }}
{{- $hub := $root.Values.keycloak.realmBootstrap.hubRealm }}
{{- $known := concat (list ($hub.adminGroup | default (first $root.Values.admin.groups))) ($hub.groups | default list) }}
{{- if not (has $group $known) }}{{ fail (printf "%s.identityProviders[%s].groupClaim.group %q is neither hubRealm.adminGroup nor a hubRealm.groups entry" $label $alias $group) }}{{ end }}
{{- $idp = merge $idp (dict "protocol" "oidc" "groupClaim" (dict "claim" $claim "value" $value "group" (printf "/%s" $group))) }}
{{- end }}
{{- else }}
{{- if .groupClaim }}{{ fail (printf "%s.identityProviders[%s]: groupClaim applies to providerId microsoft only" $label $alias) }}{{ end }}
{{- if .tenantId }}{{ fail (printf "%s.identityProviders[%s]: tenantId applies to providerId microsoft only" $label $alias) }}{{ end }}
{{- if .dedicatedApp }}{{ fail (printf "%s.identityProviders[%s]: dedicatedApp applies to providerId microsoft only" $label $alias) }}{{ end }}
{{- $idp = merge $idp (dict "hostedDomain" (.hostedDomain | default "")) }}
{{- end }}
{{- $idps = append $idps $idp }}
{{- end }}
{{- $idps | toJson }}
{{- end }}

{{/*
Tenant realms normalised to objects (JSON list). Each entry of
keycloak.realmBootstrap.tenantRealms is either a realm name (string, empty
realm) or {slug, name?, displayName?, clients: [{clientId, redirectUris?,
webOrigins?, secretName?}]}: the realm client-<slug> plus module OIDC clients
(PRD 14.2 M1 SSO wiring). Module client secrets land in the platform namespace
as Secret tenant--<slug>--keycloak-client-<clientId>; the module chart reads
that one Secret through a kubernetes-provider SecretStore authenticated as the
tenant's ESO ServiceAccount (Role rendered in realm-bootstrap-rbac.yaml). No
Keycloak credential reaches a tenant namespace.

identityProviders[] are normalised by "axle-hub.identityProviders" (shared
with the hub realm).
*/}}
{{- define "axle-hub.tenantRealms" -}}
{{- $out := list }}
{{- $ns := .Values.platform.namespace }}
{{- $realms := .Values.keycloak.realmBootstrap.tenantRealms }}
{{- if and .Values.hubRegistration.enabled (gt (len (.Values.hubRegistration.documents | default dict)) 0) }}
{{- $realms = (include "axle-hub.hubRegistrationState" . | fromJson).realms }}
{{- end }}
{{- range $realms }}
{{- if kindIs "string" . }}
{{- $out = append $out (dict "name" . "displayName" . "clients" (list) "groups" (list "pulse-admins" "pulse-viewers" "spoke-admins" "spoke-users") "groupMembers" (dict)) }}
{{- else }}
{{- $slug := required "tenantRealms[]: object entries need slug" .slug }}
{{- $name := .name | default (printf "client-%s" $slug) }}
{{- $clients := list }}
{{- range .clients }}
{{- $secret := .secretName | default (printf "tenant--%s--keycloak-client-%s" $slug .clientId) }}
{{- $client := dict "clientId" .clientId "secretName" $secret "namespace" $ns "redirectUris" (.redirectUris | default list) "webOrigins" (.webOrigins | default list) }}
{{- /* audiences: access-token aud entries (ensure_client renders one oidc-audience-mapper each), e.g. control-api on the
     tenant `pulse` client for spoke secret entry. Only rendered when set, so existing clients converge unchanged. */}}
{{- if .audiences }}{{ $_ := set $client "audiences" .audiences }}{{ end }}
{{- $clients = append $clients $client }}
{{- end }}
{{- $googleSecret := dig "identityProviderCredentials" "google" "secretName" "" $.Values.keycloak.realmBootstrap }}
{{- $rawIdps := .identityProviders | default list }}
{{- if and (not (hasKey . "identityProviders")) $googleSecret }}
{{- $rawIdps = list (dict "providerId" "google") }}
{{- end }}
{{- $idps := include "axle-hub.identityProviders" (dict "root" $ "label" (printf "tenantRealms[%s]" $slug) "slug" $slug "list" $rawIdps) | fromJsonArray }}
{{- /* spoke-admins / spoke-users: production publish and rollback (docs/runbooks/site-publish-roles.md). Not hub roles. */}}
{{- $groups := concat (list "pulse-admins" "pulse-viewers" "spoke-admins" "spoke-users") (keys (.groupMembers | default dict) | sortAlpha) | uniq }}
{{- $entry := dict "name" $name "displayName" (.displayName | default $name) "slug" $slug "smtpFrom" (.smtpFrom | default "") "clients" $clients "groups" $groups "groupMembers" (.groupMembers | default dict) }}
{{- $tSession := include "axle-hub.realmSession" (dict "label" (printf "tenantRealms[%s]" $slug) "realm" .) | fromJson }}
{{- if $tSession }}{{ $entry = merge $entry $tSession }}{{ end }}
{{- if $idps }}{{ $entry = merge $entry (dict "identityProviders" $idps) }}{{ end }}
{{- $out = append $out $entry }}
{{- end }}
{{- end }}
{{- $out | toJson }}
{{- end }}

{{/*
"true" when the hub realm lists a microsoft identity provider (with or without
dedicatedApp: on the hub realm both read the shared credentials), or a tenant
realm lists one that uses the shared multi-tenant Entra app (no dedicatedApp).
The shared credentials (ExternalSecret keycloak-microsoft-idp, realm-bootstrap
Job env) render only then, so a hub whose every microsoft realm has its own app
never waits on the shared Secret Manager entries.
*/}}
{{- define "axle-hub.microsoftIdpInUse" -}}
{{- $on := false }}
{{- range (.Values.keycloak.realmBootstrap.hubRealm.identityProviders | default list) }}
{{- if eq (toString .providerId) "microsoft" }}{{ $on = true }}{{ end }}
{{- end }}
{{- $idpRealms := .Values.keycloak.realmBootstrap.tenantRealms }}
{{- if and .Values.hubRegistration.enabled (gt (len (.Values.hubRegistration.documents | default dict)) 0) }}
{{- $idpRealms = (include "axle-hub.hubRegistrationState" . | fromJson).realms }}
{{- end }}
{{- range $idpRealms }}
{{- if kindIs "map" . }}
{{- range (.identityProviders | default list) }}
{{- if and (eq (toString .providerId) "microsoft") (not .dedicatedApp) }}{{ $on = true }}{{ end }}
{{- end }}
{{- end }}
{{- end }}
{{- if $on }}true{{ end }}
{{- end }}

{{/*
Per-realm dedicated Microsoft Entra apps (JSON list of {slug, secretName}).
One entry per tenant realm that lists providerId microsoft with dedicatedApp.
secretName is keycloak-microsoft-idp-<slug>. The shared app is not in this list.
*/}}
{{- define "axle-hub.microsoftDedicatedIdps" -}}
{{- $out := list }}
{{- $seen := list }}
{{- $dedicatedRealms := .Values.keycloak.realmBootstrap.tenantRealms }}
{{- if and .Values.hubRegistration.enabled (gt (len (.Values.hubRegistration.documents | default dict)) 0) }}
{{- $dedicatedRealms = (include "axle-hub.hubRegistrationState" . | fromJson).realms }}
{{- end }}
{{- range $dedicatedRealms }}
{{- if kindIs "map" . }}
{{- $slug := .slug }}
{{- range (.identityProviders | default list) }}
{{- if and $slug (eq (toString .providerId) "microsoft") .dedicatedApp (not (has $slug $seen)) }}
{{- $seen = append $seen $slug }}
{{- $out = append $out (dict "slug" $slug "secretName" (printf "keycloak-microsoft-idp-%s" $slug)) }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}
{{- $out | toJson }}
{{- end }}

{{/*
Public hub Mattermost hostname: chat.hostname, else hub-threads.<domain>
(slug-threads convention; spokes use module.hostnamePrefix threads).
*/}}
{{- define "axle-hub.chatHostname" -}}
{{- if .Values.chat.hostname }}{{ .Values.chat.hostname }}{{ else if .Values.domain }}hub-threads.{{ .Values.domain }}{{ end }}
{{- end }}

{{/*
Namespaces the platform ClusterSecretStore serves (JSON list, unique).
*/}}
{{- define "axle-hub.storeNamespaces" -}}
{{- $ns := list .Values.platform.namespace }}
{{- if .Values.chat.enabled }}{{ $ns = append $ns .Values.chat.namespace }}{{ end }}
{{- if and .Values.render.enabled .Values.render.jwtPublicKeyFromStore }}{{ $ns = append $ns .Values.render.namespace }}{{ end }}
{{- range .Values.platformSecrets.extraNamespaces }}{{ $ns = append $ns . }}{{ end }}
{{- $ns | uniq | toJson }}
{{- end }}

{{/*
Where the MCP servers read the governed gateway's public signing key: "configmap" (governedGateway.signing.publicKey),
"secret" (signing.publicKeyFromStore: ExternalSecret from platform--governed-gateway--PUBLIC_KEY) or "" (signing off).
Signing on with no public key is refused: the gateway would sign and every MCP server would still accept unsigned
X-Axle-Tenant / X-Axle-Persona / X-Axle-Actor headers (#1210, the Azure hubs until 2026-10-30).
*/}}
{{- define "axle-hub.gatewayVerifyKey" -}}
{{- $g := .Values.governedGateway -}}
{{- if and $g.enabled $g.signing.enabled -}}
{{- if and $g.signing.publicKey $g.signing.publicKeyFromStore -}}
{{- fail "governedGateway.signing: set publicKey or publicKeyFromStore, not both" -}}
{{- else if $g.signing.publicKey -}}
configmap
{{- else if $g.signing.publicKeyFromStore -}}
secret
{{- else -}}
{{- fail "governedGateway.signing.enabled needs signing.publicKey (PEM) or signing.publicKeyFromStore: true, or every MCP server keeps trusting unsigned tenant headers" -}}
{{- end -}}
{{- end -}}
{{- end }}

{{/*
Namespaces other than the platform namespace that receive realm-bootstrap client Secrets (JSON list, unique).
*/}}
{{/*
Confidential client-credentials clients for mention responders. Default is an
empty list (off). An entry is a Keycloak client whose service account is added
to `group` (default the hub admin group) and whose access token audience is
`audiences` (default mcp-axle). The bootstrap Job writes the client secret to
a Kubernetes Secret and does not log the value. It is not copied to Secret
Manager; ExternalSecret only reads Secret Manager.
*/}}
{{- define "axle-hub.responderClients" -}}
{{- $out := list }}
{{- $hub := .Values.keycloak.realmBootstrap.hubRealm }}
{{- $groupDefault := $hub.adminGroup | default (first .Values.admin.groups) }}
{{- range $i, $c := ($hub.responderClients | default list) }}
{{- $id := $c.clientId | default "" }}
{{- if or (gt (len $id) 63) (not (regexMatch "^[a-z0-9]([-a-z0-9]*[a-z0-9])?$" $id)) }}{{ fail (printf "hubRealm.responderClients[%d].clientId must be a client id" $i) }}{{ end }}
{{- $secret := $c.secretName | default (printf "keycloak-client-%s" $id) }}
{{- if or (gt (len $secret) 63) (not (regexMatch "^[a-z0-9]([-a-z0-9]*[a-z0-9])?$" $secret)) }}{{ fail (printf "hubRealm.responderClients[%d].secretName must be a Secret name" $i) }}{{ end }}
{{- $group := $c.group | default $groupDefault }}
{{- if or (gt (len $group) 63) (not (regexMatch "^[a-z0-9]([-a-z0-9]*[a-z0-9])?$" $group)) }}{{ fail (printf "hubRealm.responderClients[%d].group must be a Keycloak group name" $i) }}{{ end }}
{{- $aud := $c.audiences | default (list "mcp-axle") }}
{{- if not $aud }}{{ fail (printf "hubRealm.responderClients[%d].audiences must name at least mcp-axle" $i) }}{{ end }}
{{- range $a := $aud }}
{{- if or (gt (len $a) 63) (not (regexMatch "^[a-z0-9]([-a-z0-9]*[a-z0-9])?$" $a)) }}{{ fail (printf "hubRealm.responderClients[%d].audiences entry must be a client id" $i) }}{{ end }}
{{- end }}
{{- $out = append $out (dict "clientId" $id "secretName" $secret "group" $group "audiences" $aud "serviceAccount" true "standardFlow" false "publicClient" false) }}
{{- end }}
{{- $out | toJson }}
{{- end }}

{{- define "axle-hub.clientSecretNamespaces" -}}
{{- $ns := list }}
{{- range .Values.keycloak.realmBootstrap.hubRealm.clients }}
{{- if and .namespace (ne .namespace $.Values.platform.namespace) }}{{ $ns = append $ns .namespace }}{{ end }}
{{- end }}
{{- $ns | uniq | toJson }}
{{- end }}

{{/*
Hand-off copy of the platform mail Secret for a tenant (platform namespace).
*/}}
{{- define "axle-hub.tenantMailSecretName" -}}
tenant--{{ . }}--mail
{{- end }}

{{/*
Kubernetes Secret holding a bootstrap user's temporary password (platform namespace).
*/}}
{{- define "axle-hub.userSecretName" -}}
keycloak-user-{{ .username | lower | replace "." "-" | replace "@" "-" | replace "_" "-" | trunc 49 | trimSuffix "-" }}
{{- end }}

{{/*
MCP server manifest (files/mcp/<name>/tools.yaml) as a dict. Fails the render
when the package manifest is missing: a server without tiers cannot be exposed.
*/}}
{{- define "axle-hub.mcpManifest" -}}
{{- $path := printf "files/mcp/%s/tools.yaml" .name }}
{{- $raw := .root.Files.Get $path }}
{{- if not $raw }}{{ fail (printf "mcp server %q has no manifest at %s" .name $path) }}{{ end }}
{{- $raw }}
{{- end }}

{{/*
In-cluster upstream URL of an MCP server.
*/}}
{{- define "axle-hub.mcpUpstream" -}}
{{- $port := .server.port | default .root.Values.mcp.defaults.port -}}
http://mcp-{{ .name }}.{{ .root.Values.platform.namespace }}.svc.cluster.local:{{ $port }}
{{- end }}

{{/*
Governed gateway policy document (policy.json). servers: enabled MCP servers with
their upstream and tool->tier map from the package manifest, plus `effects`
(tool -> the arguments carrying recipients, principals, from, sharingScope) for
the tools whose manifest entry declares them; policySets and tenants straight
from values, after the argument-guard cross-checks.
*/}}
{{- define "axle-hub.gatewayPolicy" -}}
{{- $servers := dict }}
{{- range $name, $s := .Values.mcp.servers }}
{{- if $s.enabled }}
{{- $m := include "axle-hub.mcpManifest" (dict "root" $ "name" $name) | fromYaml }}
{{- $tools := dict }}
{{- $effects := dict }}
{{- range $m.spec.tools }}
{{- if not .tier }}{{ fail (printf "mcp server %q tool %q has no risk tier" $name .name) }}{{ end }}
{{- $_ := set $tools .name .tier }}
{{- if .effects }}
{{- include "axle-hub.checkToolEffects" (dict "server" $name "tool" .name "effects" .effects) }}
{{- $_ := set $effects .name .effects }}
{{- end }}
{{- end }}
{{- $srv := dict "upstream" (include "axle-hub.mcpUpstream" (dict "root" $ "name" $name "server" $s)) "tools" $tools }}
{{- if $effects }}{{ $_ := set $srv "effects" $effects }}{{ end }}
{{- $_ := set $servers $name $srv }}
{{- end }}
{{- end }}
{{- include "axle-hub.checkGatewayGuards" . }}
{{- include "axle-hub.checkPersonaOverrides" . }}
{{- include "axle-hub.checkActorPolicies" . }}
{{- $gwTenants := .Values.governedGateway.tenants }}
{{- if and .Values.hubRegistration.enabled (gt (len (.Values.hubRegistration.documents | default dict)) 0) }}
{{- $gwTenants = (include "axle-hub.hubRegistrationState" . | fromJson).gatewayTenants }}
{{- end }}
{{- dict "workspaceCapabilities" (.Values.governedGateway.workspaceCapabilities | default (list)) "servers" $servers "policySets" .Values.governedGateway.policySets "tenants" $gwTenants | toJson }}
{{- end }}

{{/*
A manifest tool's `effects` must be what the gateway reads: kinds recipients,
principals, from, sharingScope, repository; each one argument name or a list of them.
*/}}
{{- define "axle-hub.checkToolEffects" -}}
{{- $kinds := list "recipients" "principals" "from" "sharingScope" "repository" }}
{{- if not (kindIs "map" .effects) }}{{ fail (printf "mcp server %q tool %q: effects must be a map" .server .tool) }}{{ end }}
{{- range $k, $v := .effects }}
{{- if not (has $k $kinds) }}{{ fail (printf "mcp server %q tool %q: unknown effect %q (recipients, principals, from, sharingScope, repository)" $.server $.tool $k) }}{{ end }}
{{- $args := list }}
{{- if kindIs "string" $v }}{{ $args = list $v }}{{ else if kindIs "slice" $v }}{{ $args = $v }}{{ end }}
{{- if not $args }}{{ fail (printf "mcp server %q tool %q: effect %q must name one argument or a list" $.server $.tool $k) }}{{ end }}
{{- range $args }}
{{- if not (and (kindIs "string" .) (regexMatch "^[A-Za-z_][A-Za-z0-9_]*$" (toString .))) }}{{ fail (printf "mcp server %q tool %q: effect %q names a bad argument %v" $.server $.tool $k .) }}{{ end }}
{{- end }}
{{- end }}
{{- end }}

{{/* Persona overrides may reference only enabled servers in the rendered policy. */}}
{{- define "axle-hub.checkPersonaOverrides" -}}
{{- range $setName, $set := .Values.governedGateway.policySets }}
{{- range $persona, $override := ($set.personaOverrides | default dict) }}
{{- range ($override.servers | default list) }}
{{- $server := index $.Values.mcp.servers . | default dict }}
{{- if not $server.enabled }}{{ fail (printf "governedGateway.policySets.%s.personaOverrides.%s.servers: server %q must name an enabled MCP server" $setName $persona .) }}{{ end }}
{{- end }}
{{- range $tier, $rule := ($override.tiers | default dict) }}
{{- range $rule.servers }}
{{- $server := index $.Values.mcp.servers . | default dict }}
{{- if not $server.enabled }}{{ fail (printf "governedGateway.policySets.%s.personaOverrides.%s.tiers.%s: server %q must name an enabled MCP server" $setName $persona $tier .) }}{{ end }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}

{{/* Actor policies may reference only enabled MCP servers, valid risk tiers, and valid autonomous ceilings. */}}
{{- define "axle-hub.checkActorPolicies" -}}
{{- $validTiers := list "read" "write" "destructive" "financial" "identity" "exec" }}
{{- $validCeilings := list "none" "read" "write" "destructive" "financial" "identity" "exec" }}
{{- range $setName, $set := .Values.governedGateway.policySets }}
{{- range $i, $rule := ($set.actorPolicies | default list) }}
{{- range ($rule.servers | default list) }}
{{- $server := index $.Values.mcp.servers . | default dict }}
{{- if not $server.enabled }}{{ fail (printf "governedGateway.policySets.%s.actorPolicies[%d].servers: server %q must name an enabled MCP server" $setName $i .) }}{{ end }}
{{- end }}
{{- range ($rule.tiers | default list) }}
{{- if not (has . $validTiers) }}{{ fail (printf "governedGateway.policySets.%s.actorPolicies[%d].tiers: unknown risk tier %q" $setName $i .) }}{{ end }}
{{- end }}
{{- if $rule.autonomousCeiling }}
{{- if not (has $rule.autonomousCeiling $validCeilings) }}{{ fail (printf "governedGateway.policySets.%s.actorPolicies[%d].autonomousCeiling: unknown ceiling %q" $setName $i $rule.autonomousCeiling) }}{{ end }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Argument-guard cross-checks for mistakes the gateway would absorb without a word:
guard ids are unique per policy set; every guard exception names a rule of the
tenant's policy set and ends at most 30 days after the render (D7: exceptions are
time-limited; one that has already ended renders and is ignored, so a render that
passed never starts failing later). A domain guard without orgDomains is left to
the gateway, which refuses every address for that tenant and says why: one
tenant's gap (for example a Control API policy-set move) must not fail the whole
hub render.
*/}}
{{- define "axle-hub.checkGatewayGuards" -}}
{{- $g := .Values.governedGateway }}
{{- $latest := now | dateModify "+720h" }}
{{- range $setName, $set := $g.policySets }}
{{- $ids := list }}
{{- range (dig "guards" "rules" (list) ($set | default dict)) }}
{{- if has .id $ids }}{{ fail (printf "governedGateway.policySets.%s.guards: guard id %q is repeated" $setName .id) }}{{ end }}
{{- $ids = append $ids .id }}
{{- end }}
{{- end }}
{{- range $slug, $t := $g.tenants }}
{{- $setName := $t.policySet | default "default" }}
{{- $set := index ($g.policySets | default dict) $setName | default dict }}
{{- $ids := list }}
{{- range (dig "guards" "rules" (list) $set) }}
{{- $ids = append $ids .id }}
{{- end }}
{{- range ($t.guardExceptions | default list) }}
{{- if not (has .guard $ids) }}{{ fail (printf "governedGateway.tenants.%s.guardExceptions: guard %q is not a rule of policy set %q" $slug .guard $setName) }}{{ end }}
{{- if (mustToDate "2006-01-02T15:04:05Z07:00" .until).After $latest }}{{ fail (printf "governedGateway.tenants.%s.guardExceptions: guard %q until %s is more than 30 days away (exceptions are time-limited)" $slug .guard .until) }}{{ end }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Pod security context shared by the gateway and MCP servers.
*/}}
{{- define "axle-hub.restrictedPodSecurityContext" -}}
runAsNonRoot: true
runAsUser: 1000
runAsGroup: 1000
fsGroup: 1000
seccompProfile:
  type: RuntimeDefault
{{- end }}
{{- define "axle-hub.restrictedContainerSecurityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop: [ALL]
{{- end }}

{{/*
F4. An allowlist with no source host, no package mirror, or no path to the
Control API or the model proxy would stop every run. Fail the render then.
*/}}
{{- define "axle-hub.runnerEgressGuard" -}}
{{- $r := .Values.runners }}
{{- if $r.egressAllowlist }}
{{- if not $r.network.sourceHost }}{{ fail "runners.egressAllowlist requires runners.network.sourceHost" }}{{ end }}
{{- if not $r.network.packageMirrors }}{{ fail "runners.egressAllowlist requires runners.network.packageMirrors" }}{{ end }}
{{- if not $r.network.llmProxy }}{{ fail "runners.egressAllowlist requires runners.network.llmProxy so the model proxy stays reachable" }}{{ end }}
{{- if not $r.network.controlApi }}{{ fail "runners.egressAllowlist requires runners.network.controlApi so the Control API stays reachable" }}{{ end }}
{{- end }}
{{- end }}

{{/*
Source host (leading dot: the name and its subdomains) plus the package mirrors.
*/}}
{{- define "axle-hub.runnerAllowHosts" -}}
{{- $n := .Values.runners.network }}
{{- $hosts := list (printf ".%s" $n.sourceHost) }}
{{- range $n.packageMirrors }}
{{- $hosts = append $hosts . }}
{{- end }}
{{- join "," $hosts }}
{{- end }}

{{/*
F5. Job env that points npm, yarn, and pip at runners.network.packageMirrors.
Rendered only when runners.packageMirrorOnly and runners.egressAllowlist are
both true, so either flag alone leaves the Job env unchanged. Classification
matches services/runner/src/package-mirrors.mjs. An npm-class mirror is
required: the runner's VERIFY command is npm.
*/}}
{{- define "axle-hub.runnerPackageMirrorEnv" -}}
{{- $r := .Values.runners -}}
{{- $out := list -}}
{{- if and $r.packageMirrorOnly $r.egressAllowlist -}}
{{- if not $r.network.packageMirrors }}{{ fail "runners.packageMirrorOnly requires runners.network.packageMirrors" }}{{ end -}}
{{- $pick := dict "npm" "" "yarn" "" "pypi" "" -}}
{{- $files := list -}}
{{- $hosts := list -}}
{{- range $r.network.packageMirrors -}}
{{- $host := lower . -}}
{{- $hosts = append $hosts $host -}}
{{- if contains "yarn" $host -}}
{{- if not (index $pick "yarn") }}{{- $_ := set $pick "yarn" $host }}{{- end -}}
{{- else if contains "pythonhosted" $host -}}
{{- $files = append $files $host -}}
{{- else if or (eq $host "pypi.org") (hasSuffix ".pypi.org" $host) (hasPrefix "pypi." $host) -}}
{{- if not (index $pick "pypi") }}{{- $_ := set $pick "pypi" $host }}{{- end -}}
{{- else if contains "npm" $host -}}
{{- if not (index $pick "npm") }}{{- $_ := set $pick "npm" $host }}{{- end -}}
{{- end -}}
{{- end -}}
{{- $npm := index $pick "npm" -}}
{{- $yarn := index $pick "yarn" -}}
{{- $pypi := index $pick "pypi" -}}
{{- if not $npm }}{{ fail "runners.packageMirrorOnly requires an npm package mirror in runners.network.packageMirrors" }}{{ end -}}
{{- $out = append $out (dict "name" "RUNNER_PACKAGE_MIRROR_ONLY" "value" "true") -}}
{{- $out = append $out (dict "name" "RUNNER_PACKAGE_MIRRORS" "value" (join "," $hosts)) -}}
{{- $out = append $out (dict "name" "NPM_CONFIG_REGISTRY" "value" (printf "https://%s/" $npm)) -}}
{{- if $yarn -}}
{{- $out = append $out (dict "name" "YARN_REGISTRY" "value" (printf "https://%s" $yarn)) -}}
{{- $out = append $out (dict "name" "YARN_NPM_REGISTRY_SERVER" "value" (printf "https://%s" $yarn)) -}}
{{- else -}}
{{- $out = append $out (dict "name" "YARN_REGISTRY" "value" (printf "https://%s/" $npm)) -}}
{{- $out = append $out (dict "name" "YARN_NPM_REGISTRY_SERVER" "value" (printf "https://%s/" $npm)) -}}
{{- end -}}
{{- if $pypi -}}
{{- $out = append $out (dict "name" "PIP_INDEX_URL" "value" (printf "https://%s/simple" $pypi)) -}}
{{- $out = append $out (dict "name" "UV_DEFAULT_INDEX" "value" (printf "https://%s/simple" $pypi)) -}}
{{- $trusted := prepend $files $pypi -}}
{{- $out = append $out (dict "name" "PIP_TRUSTED_HOST" "value" (join " " $trusted)) -}}
{{- end -}}
{{- end -}}
{{- $out | toJson -}}
{{- end }}

{{/*
Runner Job template (batch/v1 Job, pretty JSON) the Control API clones per run.
metadata.name is a placeholder; labels are the runner contract the runners
namespace NetworkPolicies select on (axle.dev/component: runner).
The pod mounts two emptyDirs and no Secret.
*/}}
{{- define "axle-hub.runnerJob" -}}
{{- include "axle-hub.runnerEgressGuard" . }}
{{- $r := .Values.runners }}
{{- $labels := dict "axle.dev/component" "runner" "app.kubernetes.io/name" "runner" "app.kubernetes.io/managed-by" "control-api" }}
{{- $podSecurity := dict "runAsNonRoot" true "runAsUser" 1000 "runAsGroup" 1000 "fsGroup" 1000 "seccompProfile" (dict "type" "RuntimeDefault") }}
{{- $containerSecurity := dict "allowPrivilegeEscalation" false "readOnlyRootFilesystem" true "runAsNonRoot" true "runAsUser" 1000 "runAsGroup" 1000 "privileged" false "capabilities" (dict "drop" (list "ALL")) "seccompProfile" (dict "type" "RuntimeDefault") }}
{{- $env := list (dict "name" "HOME" "value" "/tmp") (dict "name" "GIT_TERMINAL_PROMPT" "value" "0") }}
{{- /* Azure Workload Identity (plan unit A2): the webhook injects the AZURE_* env and the projected token on labelled pods.
   Q6: the runner does not read that token. F4 drops the label when the egress allowlist is on. */ -}}
{{- $podLabels := $labels }}
{{- if eq (.Values.cloud.provider | default "gcp") "azure" }}
{{- $env = append $env (dict "name" "AXLE_CLOUD_PROVIDER" "value" "azure") }}
{{- if not $r.egressAllowlist }}
{{- $podLabels = merge (dict "azure.workload.identity/use" "true") $labels }}
{{- end }}
{{- end }}
{{- if $r.egressAllowlist }}
{{- $proxy := printf "http://egress-proxy.%s.svc.cluster.local:%v" $r.namespace ($r.network.egressProxy.port | default 3128) }}
{{- $env = append $env (dict "name" "RUNNER_EGRESS_ALLOWLIST" "value" "true") }}
{{- $env = append $env (dict "name" "RUNNER_EGRESS_ALLOW_HOSTS" "value" (include "axle-hub.runnerAllowHosts" .)) }}
{{- $env = append $env (dict "name" "HTTP_PROXY" "value" $proxy) }}
{{- $env = append $env (dict "name" "HTTPS_PROXY" "value" $proxy) }}
{{- $env = append $env (dict "name" "NO_PROXY" "value" "localhost,127.0.0.1,.svc,.svc.cluster.local,.cluster.local") }}
{{- /* Node fetch ignores HTTPS_PROXY unless this is set. */ -}}
{{- $env = append $env (dict "name" "NODE_USE_ENV_PROXY" "value" "1") }}
{{- end }}
{{- if $r.spendCeiling }}
{{- $env = append $env (dict "name" "RUNNER_SPEND_CEILING" "value" "true") }}
{{- end }}
{{- range include "axle-hub.runnerPackageMirrorEnv" . | fromJsonArray }}
{{- $env = append $env . }}
{{- end }}
{{- /* llm task kind (plan C62): the coder command line only; the LiteLLM URL and the run key come from the claim. */ -}}
{{- if and $r.llm $r.llm.enabled $r.llm.coderCommand }}
{{- $env = append $env (dict "name" "RUNNER_CODER_COMMAND" "value" $r.llm.coderCommand) }}
{{- end }}
{{- if and $r.llm $r.llm.enabled $r.llm.coderEngine }}
{{- $env = append $env (dict "name" "RUNNER_CODER_ENGINE" "value" $r.llm.coderEngine) }}
{{- end }}
{{- if and $r.llm $r.llm.enabled $r.llm.maxTurns }}
{{- $env = append $env (dict "name" "RUNNER_MAX_TURNS" "value" ($r.llm.maxTurns | toString)) }}
{{- end }}
{{- $mounts := list (dict "name" "work" "mountPath" "/work") (dict "name" "tmp" "mountPath" "/tmp") }}
{{- $container := dict "name" "runner" "image" $r.image "imagePullPolicy" "IfNotPresent" "env" $env "securityContext" $containerSecurity "resources" $r.job.resources "volumeMounts" $mounts }}
{{- $volumes := list (dict "name" "work" "emptyDir" (dict "sizeLimit" $r.job.workSizeLimit)) (dict "name" "tmp" "emptyDir" (dict "sizeLimit" $r.job.tmpSizeLimit)) }}
{{- $podSpec := dict "serviceAccountName" $r.serviceAccount.name "automountServiceAccountToken" false "enableServiceLinks" false "restartPolicy" "Never" "securityContext" $podSecurity "containers" (list $container) "volumes" $volumes }}
{{- /* safe-to-evict false: a GKE scale-down must not delete a running runner (backoffLimit 0 cannot reschedule). */ -}}
{{- $podAnnotations := dict "axle.dev/needs-k8s-api" "false" "cluster-autoscaler.kubernetes.io/safe-to-evict" "false" }}
{{- $podTemplate := dict "metadata" (dict "labels" $podLabels "annotations" $podAnnotations) "spec" $podSpec }}
{{- $spec := dict "backoffLimit" $r.job.backoffLimit "ttlSecondsAfterFinished" $r.job.ttlSecondsAfterFinished "activeDeadlineSeconds" $r.job.activeDeadlineSeconds "template" $podTemplate }}
{{- dict "apiVersion" "batch/v1" "kind" "Job" "metadata" (dict "name" "runner-PLACEHOLDER" "namespace" $r.namespace "labels" $labels) "spec" $spec | toPrettyJson }}
{{- end }}

{{/*
axle-hub.runnerPythonChromiumJob (#2606): isolated Python + Chromium verification Job template.
Preserves identical non-root, read-only root, drop ALL, RuntimeDefault seccomp, ServiceAccount,
automountServiceAccountToken=false, and egress proxy hardening as axle-hub.runnerJob, adding only
the memory-backed /dev/shm emptyDir and Chromium/Python env variables.
*/}}
{{- define "axle-hub.runnerPythonChromiumJob" -}}
{{- $r := .Values.runners }}
{{- $pc := $r.profiles.pythonChromium }}
{{- if not (regexMatch "@sha256:[a-fA-F0-9]{64}$" ($pc.image | default "")) }}{{ fail (printf "runners.profiles.pythonChromium.image must be pinned by digest, got %q" ($pc.image | default "")) }}{{ end }}
{{- $job := include "axle-hub.runnerJob" . | fromJson }}
{{- $spec := $job.spec }}
{{- $podSpec := $spec.template.spec }}
{{- $c := index $podSpec.containers 0 }}
{{- $_ := set $c "image" $pc.image }}
{{- if $pc.resources }}{{- $_ := set $c "resources" $pc.resources }}{{- end }}
{{- $env := $c.env | default list }}
{{- $env = append $env (dict "name" "PYTHONDONTWRITEBYTECODE" "value" "1") }}
{{- $env = append $env (dict "name" "CHROMIUM_BIN" "value" "/usr/bin/chromium") }}
{{- $env = append $env (dict "name" "CHROME_BIN" "value" "/usr/bin/chromium") }}
{{- $env = append $env (dict "name" "PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH" "value" "/usr/bin/chromium") }}
{{- $env = append $env (dict "name" "XDG_CONFIG_HOME" "value" "/tmp/.config") }}
{{- $env = append $env (dict "name" "XDG_CACHE_HOME" "value" "/tmp/.cache") }}
{{- $_ := set $c "env" $env }}
{{- $mounts := append ($c.volumeMounts | default list) (dict "name" "dshm" "mountPath" "/dev/shm") }}
{{- $_ := set $c "volumeMounts" $mounts }}
{{- $volumes := append ($podSpec.volumes | default list) (dict "name" "dshm" "emptyDir" (dict "medium" "Memory" "sizeLimit" ($pc.shmSizeLimit | default "256Mi"))) }}
{{- $_ := set $podSpec "volumes" $volumes }}
{{- $_ := set $podSpec "containers" (list $c) }}
{{- $_ := set $spec.template "spec" $podSpec }}
{{- $_ := set $job "spec" $spec }}
{{- $job | toPrettyJson }}
{{- end }}

{{/*
Kubernetes Secret name for one tenant credential of an MCP server:
mcp-<server>-cred-<slug>-<key lowercased, _ -> ->. Deterministic and DNS-1123.
*/}}
{{/*
humanPlankaKeyId: HUMAN_<LOCAL>_<8 hex of sha256(email)>. Same formula as
services/control-api/src/hub-planka-contract.js. Not the tenant key API_KEY.
*/}}
{{- define "axle-hub.humanPlankaKeyId" -}}
{{- $email := . | lower | trim }}
{{- $local := regexReplaceAll "@.*$" $email "" }}
{{- $safe := regexReplaceAll "[^a-z0-9]+" $local "_" | trimAll "_" | trunc 32 }}
{{- if not $safe }}{{ fail (printf "hubPlanka.admins email %q has no usable local part" .) }}{{ end }}
{{- $hash := upper (trunc 8 (sha256sum $email)) }}
{{- printf "HUMAN_%s_%s" (upper $safe) $hash }}
{{- end }}

{{- define "axle-hub.mcpCredSecretName" -}}
{{- printf "mcp-%s-cred-%s-%s" .server .slug (.key | lower | replace "_" "-") | trunc 253 | trimSuffix "-" -}}
{{- end }}

{{/*
Tenant credentials of one MCP server for one tenant, as a JSON list of {key, remote}: `key` is the
file name suffix (<slug>__<key>) and the Secret name part, `remote` the Secret Manager suffix
(int--<server>--<slug>--<remote>). The manifest's spec.credentials.keys come first (key = remote).
A manifest with spec.credentials.personaKeys adds one entry per persona of the gateway's allow-list
governedGateway.tenants.<slug>.personas (plan C13; one source of truth: a persona the gateway admits
is a persona whose key reaches the server): key = <PERSONA><suffix>, PERSONA = the id upper-cased
with every other character run -> `_` (mcp-planka slugEnvKey). mcp.servers.<name>.personaKeyAliases
.<slug>.<persona>: <KEY> reads that persona's file from int--<server>--<slug>--<KEY> instead (a
persona that keeps an existing user's key, e.g. the hub's Carlos on the tenant key).
Usage: include "axle-hub.mcpTenantCreds" (dict "root" $ "name" $name "server" $s "manifest" $m "slug" $slug) | fromJsonArray
*/}}
{{- define "axle-hub.mcpTenantCreds" -}}
{{- $out := list }}
{{- range $key := .manifest.spec.credentials.keys }}
{{- $out = append $out (dict "key" $key "remote" $key) }}
{{- end }}
{{- $pk := .manifest.spec.credentials.personaKeys }}
{{- $aliases := index (.server.personaKeyAliases | default dict) .slug | default dict }}
{{- $personas := list }}
{{- $gwTenants := .root.Values.governedGateway.tenants | default dict }}
{{- if and .root.Values.hubRegistration.enabled (gt (len (.root.Values.hubRegistration.documents | default dict)) 0) }}
{{- $gwTenants = (include "axle-hub.hubRegistrationState" .root | fromJson).gatewayTenants }}
{{- end }}
{{- with index $gwTenants .slug }}{{ $personas = .personas | default list }}{{ end }}
{{- if and $aliases (not $pk) }}{{ fail (printf "mcp.servers.%s.personaKeyAliases: the %s manifest has no spec.credentials.personaKeys" .name .name) }}{{ end }}
{{- range $p, $_ := $aliases }}
{{- if not (has $p $personas) }}{{ fail (printf "mcp.servers.%s.personaKeyAliases.%s.%s: persona %q is not in governedGateway.tenants.%s.personas" $.name $.slug $p $p $.slug) }}{{ end }}
{{- end }}
{{- $credSlug := .slug }}
{{- if and (eq .name "planka") .root.Values.hubPlanka .root.Values.hubPlanka.admins }}
{{- $seen := dict }}
{{- range $admin := .root.Values.hubPlanka.admins }}
{{- if eq $credSlug "hub" }}
{{- $id := include "axle-hub.humanPlankaKeyId" $admin.email }}
{{- if hasKey $seen $id }}{{ fail (printf "hubPlanka.admins: %q collides with another hub admin on %s" $admin.email $id) }}{{ end }}
{{- $seen = merge $seen (dict $id true) }}
{{- $key := printf "%s_API_KEY" $id }}
{{- $out = append $out (dict "key" $key "remote" $key) }}
{{- end }}
{{- end }}
{{- end }}
{{- if $pk }}
{{- range $p := $personas }}
{{- $key := printf "%s%s" (regexReplaceAll "[^A-Z0-9]+" (upper $p) "_" | trimAll "_") ($pk.suffix | default "_API_KEY") }}
{{- $out = append $out (dict "key" $key "remote" (index $aliases $p | default $key)) }}
{{- end }}
{{- end }}
{{- /* Runtime specialist seats with their own Planka user (runtime-specialists D13): mcp.servers.planka.specialistSeats
  .<slug>: [seat id, ...] mounts int--planka--<slug>--SEAT_<ID>_API_KEY as <slug>__SEAT_<ID>_API_KEY. A separate
  name space from pack persona keys; the Control API mints the key on an approved opt-in. */}}
{{- $seats := index (.server.specialistSeats | default dict) .slug | default list }}
{{- if and $seats (ne .name "planka") }}{{ fail (printf "mcp.servers.%s.specialistSeats: only mcp-planka holds seat keys" .name) }}{{ end }}
{{- $seatSeen := dict }}
{{- range $id := $seats }}
{{- if not (regexMatch "^[a-z][a-z0-9-]{0,30}$" (toString $id)) }}{{ fail (printf "mcp.servers.planka.specialistSeats.%s: %q is not a specialist id" $.slug (toString $id)) }}{{ end }}
{{- if has $id $personas }}{{ fail (printf "mcp.servers.planka.specialistSeats.%s: %s is a pack persona of governedGateway.tenants.%s.personas, not a runtime specialist" $.slug $id $.slug) }}{{ end }}
{{- $env := regexReplaceAll "[^A-Z0-9]+" (upper $id) "_" | trimAll "_" }}
{{- if eq $env "ADMIN" }}{{ fail (printf "mcp.servers.planka.specialistSeats.%s: %s would read the Control API provisioner key" $.slug $id) }}{{ end }}
{{- if hasKey $seatSeen $env }}{{ fail (printf "mcp.servers.planka.specialistSeats.%s: %s shares the key slot SEAT_%s_API_KEY with another seat" $.slug $id $env) }}{{ end }}
{{- $seatSeen = merge $seatSeen (dict $env true) }}
{{- $key := printf "SEAT_%s_API_KEY" $env }}
{{- $out = append $out (dict "key" $key "remote" $key) }}
{{- end }}
{{- $out | toJson }}
{{- end }}

{{/*
Hub Mattermost accounts a hub persona may post conversation replies as.
Fails the render on a bad entry. Spoke personas are not listed here.
*/}}
{{- define "axle-hub.validatePersonaMattermostAccounts" -}}
{{- $seen := dict }}
{{- range $a := ((.Values.hubMattermost).personaAccounts | default list) }}
{{- $persona := $a.persona | default "" }}
{{- if not (regexMatch "^[a-z][a-z0-9-]{0,40}$" $persona) }}
{{- fail (printf "hubMattermost.personaAccounts persona %q must be a persona id" $persona) }}
{{- end }}
{{- if hasKey $seen $persona }}{{ fail (printf "hubMattermost.personaAccounts lists %s twice" $persona) }}{{ end }}
{{- $_ := set $seen $persona "1" }}
{{- if not (regexMatch "^[a-z0-9][a-z0-9._-]{0,63}$" ($a.username | default "")) }}
{{- fail (printf "hubMattermost.personaAccounts %s username %q must be a Mattermost username" $persona ($a.username | default "")) }}
{{- end }}
{{- if not (regexMatch "^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$" ($a.secretComponent | default "")) }}
{{- fail (printf "hubMattermost.personaAccounts %s secretComponent %q is not a Secret Manager component" $persona ($a.secretComponent | default "")) }}
{{- end }}
{{- if not (regexMatch "^[A-Z][A-Z0-9_]{0,62}$" ($a.secretKey | default "")) }}
{{- fail (printf "hubMattermost.personaAccounts %s secretKey %q must be an env-style key" $persona ($a.secretKey | default "")) }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Comma-separated persona ids, in values order. Empty when none are configured.
*/}}
{{- define "axle-hub.personaMattermostAccountIds" -}}
{{- $ids := list }}
{{- range $a := ((.Values.hubMattermost).personaAccounts | default list) }}
{{- $ids = append $ids $a.persona }}
{{- end }}
{{- join "," $ids }}
{{- end }}

{{/*
Mention router rules (ADR-011). Fails the render on a route that could not be
applied safely: a persona without an id, a webhook that is not https, a URL
with embedded credentials, a secret ref that is not an env-style key, or an
auth header value written into the chart.
*/}}
{{/*
A responder route is either the string webhook/queue, with url fields on the
responder, or a route object. The result is the values shape (urlSecretKey),
not the env JSON.
*/}}
{{- define "axle-hub.responderRoute" -}}
{{- $route := .route | default "" -}}
{{- if kindIs "string" $route -}}
{{- $out := dict "type" $route -}}
{{- if .url }}{{- $_ := set $out "url" .url }}{{- end -}}
{{- if .urlSecretKey }}{{- $_ := set $out "urlSecretKey" .urlSecretKey }}{{- end -}}
{{- if .authHeader }}{{- $_ := set $out "authHeader" .authHeader }}{{- end -}}
{{- $out | toJson -}}
{{- else -}}
{{- $route | toJson -}}
{{- end -}}
{{- end }}

{{- define "axle-hub.mentionRouteList" -}}
{{- if .routes -}}
{{ .routes | toJson }}
{{- else if .route -}}
{{ list .route | toJson }}
{{- else -}}
[]
{{- end -}}
{{- end }}

{{- define "axle-hub.validateMentionRoute" -}}
{{- $name := .name }}
{{- $route := .route }}
{{- if eq $route.type "persona" }}
{{- if not (regexMatch "^[a-z][a-z0-9-]{0,40}$" ($route.persona | default "")) }}{{ fail (printf "mentionRouter.rules %s persona route needs a persona id" $name) }}{{ end }}
{{- if and $route.slug (ne $route.slug "hub") }}{{ fail (printf "mentionRouter.rules %s persona route slug must be hub" $name) }}{{ end }}
{{- else if eq $route.type "webhook" }}
{{- $url := $route.url | default "" }}
{{- $urlKey := $route.urlSecretKey | default "" }}
{{- if and $url $urlKey }}{{ fail (printf "mentionRouter.rules %s webhook sets both url and urlSecretKey" $name) }}{{ end }}
{{- if and (not $url) (not $urlKey) }}{{ fail (printf "mentionRouter.rules %s webhook needs an https url or urlSecretKey" $name) }}{{ end }}
{{- if and $url (not (regexMatch "^https://[^\\s@]+$" $url)) }}{{ fail (printf "mentionRouter.rules %s webhook url must be https and must not carry credentials" $name) }}{{ end }}
{{- if and $urlKey (not (regexMatch "^[A-Z][A-Z0-9_]{0,80}$" $urlKey)) }}{{ fail (printf "mentionRouter.rules %s webhook urlSecretKey must be an env-style key" $name) }}{{ end }}
{{- if $route.authHeader }}
{{- $header := $route.authHeader }}
{{- $headerName := $header.name | default "Authorization" }}
{{- if not (regexMatch "^[A-Za-z][A-Za-z0-9-]{0,39}$" $headerName) }}{{ fail (printf "mentionRouter.rules %s webhook auth header name is not accepted" $name) }}{{ end }}
{{- if or $header.value $header.token }}{{ fail (printf "mentionRouter.rules %s webhook auth header value must be a Secret Manager key, not a literal" $name) }}{{ end }}
{{- $secretKey := $header.secretKey | default "" }}
{{- if not (regexMatch "^[A-Z][A-Z0-9_]{0,80}$" $secretKey) }}{{ fail (printf "mentionRouter.rules %s webhook auth header secretKey must be an env-style key" $name) }}{{ end }}
{{- end }}
{{- else if eq $route.type "queue" }}
{{- else if ne $route.type "ignore" }}
{{- fail (printf "mentionRouter.rules %s route.type must be persona, webhook, queue, or ignore" $name) }}
{{- end }}
{{- end }}

{{/*
Hub chat provider (plan unit A11). teams: the hub bot replaces the hub Mattermost, so the Mattermost bot, the
hub Mattermost tools and the mention router (ADR-011, Mattermost-only) are off, and the ops channel and service URL
are set. none: no hub chat at all.
*/}}
{{- define "axle-hub.validateHubChat" -}}
{{- $c := .Values.controlApi }}
{{- $p := $c.chat.provider | default "mattermost" }}
{{- if ne $p "mattermost" }}
{{- if $c.chat.enabled }}{{ fail (printf "controlApi.chat.enabled (the Mattermost bot) needs controlApi.chat.provider mattermost, not %s" $p) }}{{ end }}
{{- if (.Values.hubMattermost).enabled }}{{ fail (printf "hubMattermost.enabled needs controlApi.chat.provider mattermost, not %s (use controlApi.chat.teams.tools)" $p) }}{{ end }}
{{- if (.Values.mentionRouter).enabled }}{{ fail (printf "mentionRouter is Mattermost-only (ADR-011) and the chart will not render it with controlApi.chat.provider %s. Set mentionRouter.enabled false. A Teams hub takes mentions on the hub gateway's msteams channel; MCP_AXLE_MENTION_QUEUE_ENABLED stays false." $p) }}{{ end }}
{{- end }}
{{- if eq $p "teams" }}
{{- $t := $c.chat.teams | default dict }}
{{- if not $t.serviceUrl }}{{ fail "controlApi.chat.teams.serviceUrl is required with provider teams" }}{{ end }}
{{- if not $t.opsConversationId }}{{ fail "controlApi.chat.teams.opsConversationId is required with provider teams" }}{{ end }}
{{- end }}
{{- end }}

{{/*
Secret Manager key names retained in the mention-router ExternalSecret for a
rollback soak. Validates the raw value before defaulting so malformed inputs
("", false, 0, {}, null, non-list, invalid entries, duplicates) fail even when
schema validation is skipped or mentionRouter.enabled is false. Callers pass
the root context.
*/}}
{{- define "axle-hub.mentionRetainedSecretKeys" -}}
{{- $mr := .Values.mentionRouter | default dict }}
{{- $retained := list }}
{{- if hasKey $mr "retainedSecretKeys" }}
{{- $rawRetained := index $mr "retainedSecretKeys" }}
{{- if not (kindIs "slice" $rawRetained) }}{{ fail "mentionRouter.retainedSecretKeys must be a list of Secret Manager key names" }}{{ end }}
{{- $retained = $rawRetained }}
{{- end }}
{{- $seen := dict }}
{{- range $i, $key := $retained }}
{{- if or (not (kindIs "string" $key)) (not (regexMatch "^[A-Z][A-Z0-9_]{0,80}$" ($key | toString))) }}{{ fail (printf "mentionRouter.retainedSecretKeys entry %d must be an env-style Secret Manager key name, not a literal value or URL" $i) }}{{ end }}
{{- if hasKey $seen $key }}{{ fail (printf "mentionRouter.retainedSecretKeys lists %s twice" $key) }}{{ end }}
{{- $_ := set $seen $key "1" }}
{{- end }}
{{- $retained | toJson }}
{{- end }}

{{- define "axle-hub.validateMentionRouter" -}}
{{- $mr := .Values.mentionRouter | default dict }}
{{- /* Retained keys are checked with the router on or off: they render in the ExternalSecret either way. */}}
{{- $_ := include "axle-hub.mentionRetainedSecretKeys" . }}
{{- if $mr.enabled }}
{{- if not .Values.controlApi.enabled }}{{ fail "mentionRouter.enabled requires controlApi.enabled" }}{{ end }}
{{- if ne (.Values.controlApi.chat.provider | default "mattermost") "mattermost" }}{{ fail (printf "mentionRouter is Mattermost-only (ADR-011) and the chart will not render it with controlApi.chat.provider %s. Set mentionRouter.enabled false. A Teams hub takes mentions on the hub gateway's msteams channel; MCP_AXLE_MENTION_QUEUE_ENABLED stays false." (.Values.controlApi.chat.provider | default "mattermost")) }}{{ end }}
{{- if not .Values.chat.enabled }}{{ fail "mentionRouter.enabled requires chat.enabled so Mattermost can reach the control API" }}{{ end }}
{{- if not ((.Values.chat.network).enabled) }}{{ fail "mentionRouter.enabled requires chat.network.enabled" }}{{ end }}
{{- $q := $mr.queue | default dict }}
{{- $retention := $q.retentionHours | default 168 }}
{{- if or (lt ($retention | int) 1) (gt ($retention | int) 2160) }}{{ fail "mentionRouter.queue.retentionHours must be from 1 to 2160" }}{{ end }}
{{- $pending := $q.maxPending | default 500 }}
{{- if or (lt ($pending | int) 1) (gt ($pending | int) 5000) }}{{ fail "mentionRouter.queue.maxPending must be from 1 to 5000" }}{{ end }}
{{- $wait := $q.maxWaitSeconds | default 25 }}
{{- if or (lt ($wait | int) 0) (gt ($wait | int) 60) }}{{ fail "mentionRouter.queue.maxWaitSeconds must be from 0 to 60" }}{{ end }}
{{- range $c := ($q.callers | default list) }}
{{- $scopes := $c.scopes | default list }}
{{- if not $scopes }}{{ fail "mentionRouter.queue.callers entry needs scopes" }}{{ end }}
{{- range $scope := $scopes }}
{{- if and (ne $scope "mentions:read") (and (ne $scope "mentions:ack") (ne $scope "mentions:wait")) }}{{ fail (printf "mentionRouter.queue.callers scope %s is not mentions:read, mentions:ack, or mentions:wait" $scope) }}{{ end }}
{{- end }}
{{- if eq $c.kind "human" }}
{{- if ne ($c.role | default "") "hub-admin" }}{{ fail "mentionRouter.queue.callers human role must be hub-admin" }}{{ end }}
{{- else if eq $c.kind "hub-agent" }}
{{- if not (regexMatch "^[a-z][a-z0-9-]{0,40}$" ($c.persona | default "")) }}{{ fail "mentionRouter.queue.callers hub-agent persona must be a persona id" }}{{ end }}
{{- else if eq $c.kind "service-account" }}
{{- if or $c.role $c.persona }}{{ fail "mentionRouter.queue.callers service-account names clientId, not role or persona" }}{{ end }}
{{- if or (gt (len ($c.clientId | default "")) 63) (not (regexMatch "^[a-z0-9]([-a-z0-9]*[a-z0-9])?$" ($c.clientId | default ""))) }}{{ fail "mentionRouter.queue.callers service-account clientId must be a client id" }}{{ end }}
{{- else }}{{ fail "mentionRouter.queue.callers kind must be human, hub-agent, or service-account" }}{{ end }}
{{- end }}
{{- $seen := dict }}
{{- range $i, $rule := ($mr.rules | default list) }}
{{- $name := $rule.name | default "" }}
{{- if not (regexMatch "^[a-z][a-z0-9-]{0,40}$" $name) }}{{ fail (printf "mentionRouter.rules[%d].name must be a short slug" $i) }}{{ end }}
{{- if hasKey $seen $name }}{{ fail (printf "mentionRouter.rules name %s is duplicated" $name) }}{{ end }}
{{- $_ := set $seen $name "1" }}
{{- $mention := $rule.mention | default "" | trimPrefix "@" }}
{{- if not (regexMatch "^[a-z0-9][a-z0-9._-]{0,63}$" $mention) }}{{ fail (printf "mentionRouter.rules %s mention must be a Mattermost username" $name) }}{{ end }}
{{- $channel := $rule.channel | default "" | trimPrefix "@" }}
{{- if and $channel (ne $channel "*") }}
{{- if not (regexMatch "(?i)^[a-z0-9][a-z0-9._-]{0,63}$" $channel) }}{{ fail (printf "mentionRouter.rules %s channel must be a channel name, *, or empty" $name) }}{{ end }}
{{- end }}
{{- if and $rule.route $rule.routes }}{{ fail (printf "mentionRouter.rules %s sets both route and routes" $name) }}{{ end }}
{{- $payload := $rule.payload | default "" }}
{{- if and $payload (ne $payload "ids") (ne $payload "full") }}{{ fail (printf "mentionRouter.rules %s payload must be ids or full" $name) }}{{ end }}
{{- if and $rule.requireHubAdmin (eq $payload "full") }}{{ fail (printf "mentionRouter.rules %s requireHubAdmin refuses payload full" $name) }}{{ end }}
{{- if $rule.rateLimit }}
{{- if hasKey $rule.rateLimit "perThreadPerHour" }}
{{- $pt := $rule.rateLimit.perThreadPerHour | int }}
{{- if or (lt $pt 1) (gt $pt 1000) }}{{ fail (printf "mentionRouter.rules %s rateLimit.perThreadPerHour must be 1 to 1000" $name) }}{{ end }}
{{- end }}
{{- if hasKey $rule.rateLimit "perAuthorPerHour" }}
{{- $pa := $rule.rateLimit.perAuthorPerHour | int }}
{{- if or (lt $pa 1) (gt $pa 1000) }}{{ fail (printf "mentionRouter.rules %s rateLimit.perAuthorPerHour must be 1 to 1000" $name) }}{{ end }}
{{- end }}
{{- end }}
{{- $responders := $rule.responders | default list }}
{{- $routes := include "axle-hub.mentionRouteList" $rule | fromJsonArray }}
{{- if and (not $routes) (not $responders) }}{{ fail (printf "mentionRouter.rules %s needs route, routes, or responders" $name) }}{{ end }}
{{- $queues := 0 }}
{{- $ignores := 0 }}
{{- range $route := $routes }}
{{- include "axle-hub.validateMentionRoute" (dict "name" $name "route" $route) }}
{{- if eq $route.type "queue" }}{{- $queues = add $queues 1 }}{{- end }}
{{- if eq $route.type "ignore" }}{{- $ignores = add $ignores 1 }}{{- end }}
{{- end }}
{{- if gt $queues 1 }}{{ fail (printf "mentionRouter.rules %s has more than one queue route" $name) }}{{ end }}
{{- if and $ignores (gt (len $routes) 1) }}{{ fail (printf "mentionRouter.rules %s ignore must be the only route" $name) }}{{ end }}
{{- $ruleWorkUrl := $rule.workUrl | default "" }}
{{- $ruleWorkKey := $rule.workUrlSecretKey | default "" }}
{{- if and $ruleWorkUrl $ruleWorkKey }}{{ fail (printf "mentionRouter.rules %s sets both workUrl and workUrlSecretKey" $name) }}{{ end }}
{{- if and $ruleWorkUrl (not (regexMatch "^https://[^\\s@]+$" $ruleWorkUrl)) }}{{ fail (printf "mentionRouter.rules %s workUrl must be https and must not carry credentials" $name) }}{{ end }}
{{- if and $ruleWorkKey (not (regexMatch "^[A-Z][A-Z0-9_]{0,80}$" $ruleWorkKey)) }}{{ fail (printf "mentionRouter.rules %s workUrlSecretKey must be an env-style key" $name) }}{{ end }}
{{- if and ($rule.workSecretKey | default "") (not (or $ruleWorkUrl $ruleWorkKey)) }}{{ fail (printf "mentionRouter.rules %s workSecretKey requires workUrl or workUrlSecretKey" $name) }}{{ end }}
{{- if and ($rule.workSecretKey | default "") (not (regexMatch "^[A-Z][A-Z0-9_]{0,80}$" ($rule.workSecretKey | default ""))) }}{{ fail (printf "mentionRouter.rules %s workSecretKey must be an env-style key" $name) }}{{ end }}
{{- if or $rule.workSecret $rule.workSecretValue }}{{ fail (printf "mentionRouter.rules %s work secret must be a Secret Manager key, not a literal" $name) }}{{ end }}
{{- if $rule.workAuthHeader }}
{{- if not (or $ruleWorkUrl $ruleWorkKey) }}{{ fail (printf "mentionRouter.rules %s workAuthHeader requires workUrl or workUrlSecretKey" $name) }}{{ end }}
{{- if or $rule.workAuthHeader.value $rule.workAuthHeader.token }}{{ fail (printf "mentionRouter.rules %s workAuthHeader value must be a Secret Manager key, not a literal" $name) }}{{ end }}
{{- $ruleAuthName := $rule.workAuthHeader.name | default "Authorization" }}
{{- if not (regexMatch "^[A-Za-z][A-Za-z0-9-]{0,39}$" $ruleAuthName) }}{{ fail (printf "mentionRouter.rules %s workAuthHeader name is not accepted" $name) }}{{ end }}
{{- if not (regexMatch "^[A-Z][A-Z0-9_]{0,80}$" ($rule.workAuthHeader.secretKey | default "")) }}{{ fail (printf "mentionRouter.rules %s workAuthHeader.secretKey must be an env-style key" $name) }}{{ end }}
{{- end }}
{{- if or $ruleWorkUrl $ruleWorkKey }}
{{- $ruleWebhooks := 0 }}
{{- range $route := $routes }}{{- if eq $route.type "webhook" }}{{- $ruleWebhooks = add $ruleWebhooks 1 }}{{- end }}{{- end }}
{{- range $resp := $responders }}
{{- $rr := include "axle-hub.responderRoute" $resp | fromJson }}
{{- if eq $rr.type "webhook" }}{{- $ruleWebhooks = add $ruleWebhooks 1 }}{{- end }}
{{- end }}
{{- if eq ($ruleWebhooks | int) 0 }}{{ fail (printf "mentionRouter.rules %s work webhook requires a webhook route" $name) }}{{ end }}
{{- end }}
{{- $seenResponder := dict }}
{{- $seenPriority := dict }}
{{- range $j, $resp := $responders }}
{{- $rname := $resp.name | default "" }}
{{- if not (regexMatch "^[a-z][a-z0-9-]{0,40}$" $rname) }}{{ fail (printf "mentionRouter.rules %s responder name must be a short slug" $name) }}{{ end }}
{{- if hasKey $seenResponder $rname }}{{ fail (printf "mentionRouter.rules %s responder %s is duplicated" $name $rname) }}{{ end }}
{{- $_ := set $seenResponder $rname "1" }}
{{- $pri := $resp.priority | default 0 | int }}
{{- if or (lt $pri 1) (gt $pri 99) }}{{ fail (printf "mentionRouter.rules %s responder %s priority must be 1 to 99" $name $rname) }}{{ end }}
{{- if hasKey $seenPriority (toString $pri) }}{{ fail (printf "mentionRouter.rules %s priority %d is duplicated" $name $pri) }}{{ end }}
{{- $_ := set $seenPriority (toString $pri) "1" }}
{{- $rroute := include "axle-hub.responderRoute" $resp | fromJson }}
{{- include "axle-hub.validateMentionRoute" (dict "name" (printf "%s responder %s" $name $rname) "route" $rroute) }}
{{- if and (ne $rroute.type "webhook") (ne $rroute.type "queue") }}{{ fail (printf "mentionRouter.rules %s responder %s route must be webhook or queue" $name $rname) }}{{ end }}
{{- $workUrl := $resp.workUrl | default "" }}
{{- $workKey := $resp.workUrlSecretKey | default "" }}
{{- $workSecret := $resp.workSecretKey | default "" }}
{{- if or $workUrl $workKey $workSecret }}
{{- if ne $rroute.type "webhook" }}{{ fail (printf "mentionRouter.rules %s responder %s work webhook is only valid on a webhook route" $name $rname) }}{{ end }}
{{- end }}
{{- if and $workUrl $workKey }}{{ fail (printf "mentionRouter.rules %s responder %s sets both workUrl and workUrlSecretKey" $name $rname) }}{{ end }}
{{- if and $workSecret (not (or $workUrl $workKey)) }}{{ fail (printf "mentionRouter.rules %s responder %s workSecretKey requires workUrl or workUrlSecretKey" $name $rname) }}{{ end }}
{{- if and $workUrl (not (regexMatch "^https://[^\\s@]+$" $workUrl)) }}{{ fail (printf "mentionRouter.rules %s responder %s workUrl must be https and must not carry credentials" $name $rname) }}{{ end }}
{{- if and $workKey (not (regexMatch "^[A-Z][A-Z0-9_]{0,80}$" $workKey)) }}{{ fail (printf "mentionRouter.rules %s responder %s workUrlSecretKey must be an env-style key" $name $rname) }}{{ end }}
{{- if and $workSecret (not (regexMatch "^[A-Z][A-Z0-9_]{0,80}$" $workSecret)) }}{{ fail (printf "mentionRouter.rules %s responder %s workSecretKey must be an env-style key" $name $rname) }}{{ end }}
{{- if or $resp.workSecret $resp.workSecretValue }}{{ fail (printf "mentionRouter.rules %s responder %s work secret must be a Secret Manager key, not a literal" $name $rname) }}{{ end }}
{{- if $resp.workAuthHeader }}
{{- if ne $rroute.type "webhook" }}{{ fail (printf "mentionRouter.rules %s responder %s workAuthHeader is only valid on a webhook route" $name $rname) }}{{ end }}
{{- if not (or $workUrl $workKey) }}{{ fail (printf "mentionRouter.rules %s responder %s workAuthHeader requires workUrl or workUrlSecretKey" $name $rname) }}{{ end }}
{{- $workAuth := $resp.workAuthHeader }}
{{- if or $workAuth.value $workAuth.token }}{{ fail (printf "mentionRouter.rules %s responder %s workAuthHeader value must be a Secret Manager key, not a literal" $name $rname) }}{{ end }}
{{- $workAuthName := $workAuth.name | default "Authorization" }}
{{- if not (regexMatch "^[A-Za-z][A-Za-z0-9-]{0,39}$" $workAuthName) }}{{ fail (printf "mentionRouter.rules %s responder %s workAuthHeader name is not accepted" $name $rname) }}{{ end }}
{{- $workAuthKey := $workAuth.secretKey | default "" }}
{{- if not (regexMatch "^[A-Z][A-Z0-9_]{0,80}$" $workAuthKey) }}{{ fail (printf "mentionRouter.rules %s responder %s workAuthHeader.secretKey must be an env-style key" $name $rname) }}{{ end }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Secret Manager keys a webhook route reads, beyond the webhook token and the HMAC secret.
The values are never rendered. Callers pass the root context.
*/}}
{{- define "axle-hub.mentionRouterSecretKeys" -}}
{{- $keys := list }}
{{- range $rule := (((.Values.mentionRouter).rules) | default list) }}
{{- if $rule.workUrlSecretKey }}{{- $keys = append $keys $rule.workUrlSecretKey }}{{- end }}
{{- if $rule.workSecretKey }}{{- $keys = append $keys $rule.workSecretKey }}{{- end }}
{{- if and $rule.workAuthHeader $rule.workAuthHeader.secretKey }}{{- $keys = append $keys $rule.workAuthHeader.secretKey }}{{- end }}
{{- range $route := (include "axle-hub.mentionRouteList" $rule | fromJsonArray) }}
{{- if eq $route.type "webhook" }}
{{- if $route.urlSecretKey }}{{- $keys = append $keys $route.urlSecretKey }}{{- end }}
{{- if and $route.authHeader $route.authHeader.secretKey }}{{- $keys = append $keys $route.authHeader.secretKey }}{{- end }}
{{- end }}
{{- end }}
{{- range $resp := ($rule.responders | default list) }}
{{- $route := include "axle-hub.responderRoute" $resp | fromJson }}
{{- if eq $route.type "webhook" }}
{{- if $route.urlSecretKey }}{{- $keys = append $keys $route.urlSecretKey }}{{- end }}
{{- if and $route.authHeader $route.authHeader.secretKey }}{{- $keys = append $keys $route.authHeader.secretKey }}{{- end }}
{{- if $resp.workUrlSecretKey }}{{- $keys = append $keys $resp.workUrlSecretKey }}{{- end }}
{{- if $resp.workSecretKey }}{{- $keys = append $keys $resp.workSecretKey }}{{- end }}
{{- if and $resp.workAuthHeader $resp.workAuthHeader.secretKey }}{{- $keys = append $keys $resp.workAuthHeader.secretKey }}{{- end }}
{{- end }}
{{- end }}
{{- end }}
{{- $uniq := list }}
{{- range $key := $keys }}
{{- if not (has $key $uniq) }}{{- $uniq = append $uniq $key }}{{- end }}
{{- end }}
{{- $uniq | toJson }}
{{- end }}

{{/*
Rules JSON for MENTION_ROUTER_RULES. A single legacy route is emitted as both
`route` and `routes` so an older image still starts. A fan-out or a secret ref
is `routes` only, and the secret value is an env var name, never the value.
*/}}
{{- define "axle-hub.mentionRouterRulesJson" -}}
{{- $rules := list }}
{{- range $rule := (((.Values.mentionRouter).rules) | default list) }}
{{- $routes := include "axle-hub.mentionRouteList" $rule | fromJsonArray }}
{{- $norm := list }}
{{- $legacy := and $rule.route (not $rule.routes) (not $rule.route.urlSecretKey) (not $rule.route.authHeader) }}
{{- range $route := $routes }}
{{- if eq $route.type "webhook" }}
{{- $item := dict "type" "webhook" }}
{{- if $route.url }}{{- $_ := set $item "url" $route.url }}{{- end }}
{{- if $route.urlSecretKey }}{{- $_ := set $item "urlEnv" $route.urlSecretKey }}{{- end }}
{{- if $route.authHeader }}
{{- $_ := set $item "authHeader" (dict "name" ($route.authHeader.name | default "Authorization") "valueEnv" $route.authHeader.secretKey) }}
{{- end }}
{{- $norm = append $norm $item }}
{{- else if eq $route.type "persona" }}
{{- $norm = append $norm (dict "type" "persona" "persona" ($route.persona | default "") "slug" ($route.slug | default "hub")) }}
{{- else if eq $route.type "queue" }}
{{- $norm = append $norm (dict "type" "queue") }}
{{- else if eq $route.type "ignore" }}
{{- $norm = append $norm (dict "type" "ignore") }}
{{- end }}
{{- end }}
{{- if and (not $norm) ($rule.responders | default list) }}
{{- $queued := false }}
{{- range $resp := $rule.responders }}
{{- $src := include "axle-hub.responderRoute" $resp | fromJson }}
{{- if and (eq ($resp.priority | int) 1) (eq $src.type "webhook") }}
{{- $item := dict "type" "webhook" }}
{{- if $src.url }}{{- $_ := set $item "url" $src.url }}{{- end }}
{{- if $src.urlSecretKey }}{{- $_ := set $item "urlEnv" $src.urlSecretKey }}{{- end }}
{{- if $src.authHeader }}{{- $_ := set $item "authHeader" (dict "name" ($src.authHeader.name | default "Authorization") "valueEnv" $src.authHeader.secretKey) }}{{- end }}
{{- $norm = append $norm $item }}
{{- end }}
{{- if and (eq $src.type "queue") (not $queued) }}
{{- $norm = append $norm (dict "type" "queue") }}
{{- $queued = true }}
{{- end }}
{{- end }}
{{- end }}
{{- $resps := list }}
{{- range $resp := ($rule.responders | default list) }}
{{- $src := include "axle-hub.responderRoute" $resp | fromJson }}
{{- $item := dict "name" ($resp.name | default "") "priority" ($resp.priority | int) }}
{{- if $resp.after }}{{- $_ := set $item "after" (toString $resp.after) }}{{- end }}
{{- if eq $src.type "webhook" }}
{{- $hook := dict "type" "webhook" }}
{{- if $src.url }}{{- $_ := set $hook "url" $src.url }}{{- end }}
{{- if $src.urlSecretKey }}{{- $_ := set $hook "urlEnv" $src.urlSecretKey }}{{- end }}
{{- if $src.authHeader }}{{- $_ := set $hook "authHeader" (dict "name" ($src.authHeader.name | default "Authorization") "valueEnv" $src.authHeader.secretKey) }}{{- end }}
{{- if $resp.workUrl }}{{- $_ := set $hook "workUrl" $resp.workUrl }}{{- end }}
{{- if $resp.workUrlSecretKey }}{{- $_ := set $hook "workUrlEnv" $resp.workUrlSecretKey }}{{- end }}
{{- if $resp.workSecretKey }}{{- $_ := set $hook "workSecretEnv" $resp.workSecretKey }}{{- end }}
{{- if $resp.workAuthHeader }}{{- $_ := set $hook "workAuthHeader" (dict "name" ($resp.workAuthHeader.name | default "Authorization") "valueEnv" $resp.workAuthHeader.secretKey) }}{{- end }}
{{- $_ := set $item "route" $hook }}
{{- else }}
{{- $_ := set $item "route" (dict "type" ($src.type | default "")) }}
{{- end }}
{{- if $resp.kinds }}{{- $_ := set $item "kinds" $resp.kinds }}{{- end }}
{{- $resps = append $resps $item }}
{{- end }}
{{- $out := dict "name" ($rule.name | default "") "mention" ($rule.mention | default "") "routes" $norm }}
{{- if $resps }}{{- $_ := set $out "responders" $resps }}{{- end }}
{{- $channel := $rule.channel | default "" | trimPrefix "@" | lower }}
{{- if and $channel (ne $channel "*") }}{{- $_ := set $out "channel" $channel }}{{- end }}
{{- if $rule.authors }}{{- $_ := set $out "authors" $rule.authors }}{{- end }}
{{- if $rule.requireHubAdmin }}{{- $_ := set $out "requireHubAdmin" true }}{{- end }}
{{- if $rule.payload }}{{- $_ := set $out "payload" $rule.payload }}{{- end }}
{{- if $rule.approveGrammar }}{{- $_ := set $out "approveGrammar" true }}{{- end }}
{{- if $rule.rateLimit }}{{- $_ := set $out "rateLimit" $rule.rateLimit }}{{- end }}
{{- if $rule.workUrl }}{{- $_ := set $out "workUrl" $rule.workUrl }}{{- end }}
{{- if $rule.workUrlSecretKey }}{{- $_ := set $out "workUrlEnv" $rule.workUrlSecretKey }}{{- end }}
{{- if $rule.workSecretKey }}{{- $_ := set $out "workSecretEnv" $rule.workSecretKey }}{{- end }}
{{- if $rule.workAuthHeader }}{{- $_ := set $out "workAuthHeader" (dict "name" ($rule.workAuthHeader.name | default "Authorization") "valueEnv" $rule.workAuthHeader.secretKey) }}{{- end }}
{{- if and $legacy $norm }}{{- $_ := set $out "route" (index $norm 0) }}{{- end }}
{{- $rules = append $rules $out }}
{{- end }}
{{- $rules | toJson }}
{{- end }}

{{/* Key Vault secret name for a logical secret name (plan unit A1): the tenant slug segment is dropped (tenancy is
     the vault) and the KEY is written with dashes; slugs, servers and groups never contain underscores, so the
     mapping is exact both ways (services/control-api/src/cloud/names.js is the reference implementation). */}}
{{- define "axle-hub.kvName" -}}
{{- $n := .name -}}
{{- $hubVals := .root.Values.hub | default dict -}}
{{- $hub := $hubVals.tenantSlug | default "hub" -}}
{{- $n = regexReplaceAll "^tenant--[a-z0-9-]+--" $n "tenant--" -}}
{{- if not (regexMatch (printf "^int--[a-z0-9-]+--%s--" $hub) $n) -}}
{{- $n = regexReplaceAll "^int--([a-z0-9-]+)--[a-z0-9-]+--" $n "int--${1}--" -}}
{{- end -}}
{{- $n | replace "_" "-" -}}
{{- end -}}

{{/* Key Vault URL that holds a tenant's secrets on azure: the tenant vault, or the platform vault for the hub's own
     int-- credentials (same derivation as names.js: kv-<prefix>-t-<first 8 hex of sha1(slug)>). */}}
{{- define "axle-hub.tenantVaultUrl" -}}
{{- $az := .root.Values.cloud.azure -}}
{{- $hubVals := .root.Values.hub | default dict -}}
{{- $hub := $hubVals.tenantSlug | default "hub" -}}
{{- if eq .slug $hub -}}
{{- required "cloud.azure.platformVaultUrl is required when cloud.provider=azure" $az.platformVaultUrl -}}
{{- else -}}
{{- printf "https://kv-%s-t-%s.%s" (required "cloud.azure.keyVaultPrefix is required when cloud.provider=azure" $az.keyVaultPrefix) (sha1sum .slug | trunc 8) ($az.vaultDomain | default "vault.azure.net") -}}
{{- end -}}
{{- end -}}

{{/* ExternalSecret remoteRef.key for a logical name: unchanged on gcp, the Key Vault name on azure.
     Usage: include "axle-hub.remoteKey" (dict "root" $ "name" "platform--keycloak--DB_PASSWORD") */}}
{{- define "axle-hub.remoteKey" -}}
{{- if eq (.root.Values.cloud.provider | default "gcp") "azure" -}}
{{- include "axle-hub.kvName" (dict "root" .root "name" .name) -}}
{{- else -}}
{{- .name -}}
{{- end -}}
{{- end -}}

{{/*
Chat database TLS (plan unit A5): chat.database.sslMode (libpq names), else require on gcp (Cloud SQL,
Google-CA certificate on a private IP) and verify-full on azure (Flexible Server FQDN, public CA).
verify-ca and verify-full need chat.database.sslCa.
*/}}
{{- define "axle-hub.chatDbSslMode" -}}
{{- $db := .Values.chat.database -}}
{{- $m := $db.sslMode | default (ternary "verify-full" "require" (eq (.Values.cloud.provider | default "gcp") "azure")) -}}
{{- if and (hasPrefix "verify-" $m) (not $db.sslCa) -}}
{{- fail (printf "chat.database.sslMode %s needs chat.database.sslCa (PEM CA bundle, Terraform output postgres_ca_bundle)" $m) -}}
{{- end -}}
{{- $m -}}
{{- end -}}

{{/*
Hub render client. Cloud Run (render.cloudRun) is the supported path; render.enabled is the in-cluster fallback.
They are mutually exclusive. Output is empty; the call is for the failures.
*/}}
{{- define "axle-hub.renderClientCheck" -}}
{{- $r := .Values.render -}}
{{- $c := $r.cloudRun | default dict -}}
{{- if and $r.enabled $c.enabled -}}
{{- fail "render.enabled and render.cloudRun.enabled are mutually exclusive. Cloud Run (render.cloudRun) is the supported path; render.enabled is the in-cluster fallback." -}}
{{- end -}}
{{- if $c.enabled -}}
{{- if eq (.Values.cloud.provider | default "gcp") "azure" -}}
{{- fail "render.cloudRun is the GCP Cloud Run path. On Azure leave it off and use render.enabled." -}}
{{- end -}}
{{- if not (and .Values.controlApi.enabled .Values.controlApi.tenantJwt.enabled) -}}
{{- fail "render.cloudRun.enabled needs controlApi.enabled and controlApi.tenantJwt.enabled: the Control API signs every render token with its tenant JWT key" -}}
{{- end -}}
{{- if not (regexMatch "^https://[A-Za-z0-9][A-Za-z0-9.-]*[A-Za-z0-9]$" ($c.url | default "")) -}}
{{- fail "render.cloudRun.url must be the Cloud Run service URL (https host, no path, no trailing slash). output render_service_uri of the installation's GCP environment root." -}}
{{- end -}}
{{- if not .Values.controlApi.serviceAccount.gsaEmail -}}
{{- fail "render.cloudRun.enabled needs controlApi.serviceAccount.gsaEmail so the Control API can mint a Cloud Run ID token with Workload Identity" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/* "true" when either render backend is on. */}}
{{- define "axle-hub.renderClientOn" -}}
{{- $c := (.Values.render).cloudRun | default dict -}}
{{- if or .Values.render.enabled $c.enabled -}}true{{- end -}}
{{- end -}}

{{/* Chat database egress CIDRs as a JSON list: chat.database.cidrs, else <host>/32 (host must then be an IPv4 literal). */}}
{{- define "axle-hub.chatDbCidrs" -}}
{{- $db := .Values.chat.database -}}
{{- if $db.cidrs -}}
{{- toJson $db.cidrs -}}
{{- else -}}
{{- $h := required "chat.database.host is required when chat.enabled" $db.host -}}
{{- if not (regexMatch "^([0-9]{1,3}\\.){3}[0-9]{1,3}$" $h) -}}
{{- fail "chat.database.cidrs is required when chat.database.host is a hostname (Azure: Terraform output postgres_subnet_cidr)" -}}
{{- end -}}
{{- toJson (list (printf "%s/32" $h)) -}}
{{- end -}}
{{- end -}}

{{/*
Per-seat Planka identity (runtime-specialists D13): fail the render on a half configuration.
*/}}
{{- define "axle-hub.validateSpecialistPlankaSeats" -}}
{{- $sps := .Values.controlApi.specialistPlankaSeats | default dict }}
{{- if $sps.enabled }}
{{- if not .Values.controlApi.tenantJwt.enabled }}{{ fail "controlApi.specialistPlankaSeats needs controlApi.tenantJwt.enabled: board seating goes through the governed gateway" }}{{ end }}
{{- if not (regexMatch "^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$" ($sps.emailDomain | default "")) }}{{ fail "controlApi.specialistPlankaSeats.emailDomain must be a domain" }}{{ end }}
{{- $pl := (.Values.mcp | default dict).servers | default dict }}
{{- $planka := $pl.planka | default dict }}
{{- if not $planka.enabled }}{{ fail "controlApi.specialistPlankaSeats needs mcp.servers.planka (its SecretStore reads the provisioner keys and it serves the seat keys)" }}{{ end }}
{{- range $slug := ($sps.tenants | default list) }}
{{- if not (has $slug ($planka.tenants | default list)) }}{{ fail (printf "controlApi.specialistPlankaSeats.tenants: %s is not in mcp.servers.planka.tenants" $slug) }}{{ end }}
{{- end }}
{{- end }}
{{- end }}

{{/* Reuse the responder validation with door rules, without enabling an intake. */}}
{{- define "axle-hub.assistantDoorRules" -}}
{{- $rules := list }}
{{- if (.Values.assistantQueue).enabled }}
{{- range $name, $door := ((.Values.assistantQueue).doors | default dict) }}
{{- range $field := list "clientId" "audience" }}
{{- $value := get $door $field | default "" }}
{{- if and $value (not (regexMatch "^[A-Za-z0-9._:-]{1,64}$" $value)) }}{{ fail (printf "assistantQueue door %s %s is malformed" $name $field) }}{{ end }}
{{- end }}
{{- $ha := $door.hubAgents | default dict }}
{{- $seenPersonas := dict }}
{{- range $p := ($ha.personas | default list) }}
{{- $pid := toString ($p.id | default "") }}
{{- if not (regexMatch "^[a-z][a-z0-9-]{0,40}$" $pid) }}{{ fail (printf "assistantQueue door %s hubAgents persona id %q is invalid" $name $pid) }}{{ end }}
{{- if hasKey $seenPersonas $pid }}{{ fail (printf "assistantQueue door %s hubAgents duplicates persona %s" $name $pid) }}{{ end }}
{{- $_ := set $seenPersonas $pid true }}
{{- end }}
{{- if $door.enabled }}
{{- $rule := dict "name" $name "mention" "hub-admin-assistant" "route" (dict "type" "queue") }}
{{- if $door.responders }}{{- $_ := set $rule "responders" $door.responders }}{{- end }}
{{- $rules = append $rules $rule }}
{{- end }}
{{- end }}
{{- end }}
{{- $rules | toJson }}
{{- end }}

{{- define "axle-hub.validateAssistantQueue" -}}
{{- if (.Values.assistantQueue).enabled }}
{{- if not .Values.controlApi.enabled }}{{ fail "assistantQueue.enabled requires controlApi.enabled" }}{{ end }}
{{- $rules := include "axle-hub.assistantDoorRules" . | fromJsonArray }}
{{- $seen := dict }}
{{- if (.Values.mentionRouter).enabled }}
{{- range $rule := (.Values.mentionRouter).rules }}{{- $_ := set $seen $rule.name true }}{{- end }}
{{- end }}
{{- range $rule := $rules }}
{{- if hasKey $seen $rule.name }}{{ fail (printf "assistantQueue door %s duplicates a mentionRouter rule" $rule.name) }}{{ end }}
{{- $firstPriority := 100 }}
{{- $firstAfter := 0 }}
{{- range $resp := ($rule.responders | default list) }}
{{- $after := toString ($resp.after | default 0) }}
{{- $seconds := trimSuffix "s" (trimSuffix "m" $after) | int }}
{{- if hasSuffix "m" $after }}{{- $seconds = mul $seconds 60 | int }}{{- end }}
{{- if gt $seconds 86400 }}{{ fail (printf "assistantQueue door %s responder after must be at most 86400 seconds" $rule.name) }}{{ end }}
{{- if lt ($resp.priority | int) $firstPriority }}
{{- $firstPriority = $resp.priority | int }}
{{- $firstAfter = $seconds }}
{{- end }}
{{- end }}
{{- if ne $firstAfter 0 }}{{ fail (printf "assistantQueue door %s first responder after must be 0" $rule.name) }}{{ end }}
{{- end }}
{{- $values := deepCopy .Values }}
{{- $_ := set $values "mentionRouter" (dict "enabled" true "queue" ((.Values.assistantQueue).queue | default dict) "rules" $rules) }}
{{- $_ := set $values.controlApi.chat "provider" "mattermost" }}
{{- $_ := set $values.chat "enabled" true }}
{{- $_ := set $values.chat.network "enabled" true }}
{{- include "axle-hub.validateMentionRouter" (dict "Values" $values) }}
{{- end }}
{{- end }}

{{/* Door webhooks share the existing HMAC secret and secret-name setting. */}}
{{- define "axle-hub.assistantQueueSecretKeys" -}}
{{- $keys := list }}
{{- range $rule := (include "axle-hub.assistantDoorRules" . | fromJsonArray) }}
{{- range $resp := ($rule.responders | default list) }}
{{- $route := include "axle-hub.responderRoute" $resp | fromJson }}
{{- if eq $route.type "webhook" }}
{{- $keys = append $keys "MENTION_ROUTER_SIGNING_SECRET" }}
{{- end }}
{{- end }}
{{- end }}
{{- $values := dict "mentionRouter" (dict "rules" (include "axle-hub.assistantDoorRules" . | fromJsonArray)) }}
{{- $extra := include "axle-hub.mentionRouterSecretKeys" (dict "Values" $values) | fromJsonArray }}
{{- concat $keys $extra | uniq | toJson }}
{{- end }}
