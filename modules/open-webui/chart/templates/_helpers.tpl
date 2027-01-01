{{/*
Helpers for module-open-webui. Key names mirror axle-spoke so the fleet's
spokes/<slug>/values.yaml can be loaded as-is.
*/}}

{{- define "module.slug" -}}
{{- required "tenant.slug is required (injected by the spoke-modules ApplicationSet)" .Values.tenant.slug -}}
{{- end -}}

{{- define "module.name" -}}{{ .Values.module.name }}{{- end -}}
{{- define "module.fullname" -}}module-{{ .Values.module.name }}{{- end -}}

{{- define "module.namespace" -}}
{{- printf "%s%s" .Values.tenant.namespacePrefix (include "module.slug" .) -}}
{{- end -}}

{{- define "module.profile" -}}
{{- $p := .Values.tenant.profile | default .Values.profile | default "standard" -}}
{{- if not (hasKey .Values.profiles $p) -}}
{{- fail (printf "unknown profile %q; expected one of %s" $p (keys .Values.profiles | sortAlpha | join ", ")) -}}
{{- end -}}
{{- $p -}}
{{- end -}}

{{- define "module.profileValues" -}}
{{- index .Values.profiles (include "module.profile" .) | toYaml -}}
{{- end -}}

{{/* active | disabled | uninstall */}}
{{- define "module.state" -}}
{{- $s := .Values.module.state | default "" -}}
{{- if eq $s "uninstall" -}}
{{- if not (regexMatch "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" (.Values.module.retainDataUntil | toString)) -}}
{{- fail "module.state=uninstall requires module.retainDataUntil (YYYY-MM-DD): data is deleted only after that date by a platform Job (M6)" -}}
{{- end -}}
uninstall
{{- else if ne $s "" -}}
{{- fail (printf "module.state must be empty or \"uninstall\", got %q" $s) -}}
{{- else if .Values.module.enabled -}}
active
{{- else -}}
disabled
{{- end -}}
{{- end -}}

{{- define "module.hostname" -}}
{{- if .Values.module.hostname -}}{{ .Values.module.hostname }}
{{- else if .Values.tenant.hostname -}}{{ printf "%s.%s" .Values.module.hostnamePrefix .Values.tenant.hostname }}
{{- end -}}
{{- end -}}

{{- define "module.baseUrl" -}}
{{- with (include "module.hostname" .) }}https://{{ . }}{{ end -}}
{{- end -}}

{{- define "module.realm" -}}
{{- if .Values.hub.enabled -}}
{{- .Values.sso.realm | default .Values.hub.realm -}}
{{- else -}}
{{- .Values.sso.realm | default (printf "client-%s" (include "module.slug" .)) -}}
{{- end -}}
{{- end -}}

{{- define "module.issuer" -}}
{{- .Values.sso.issuer | default (printf "%s/realms/%s" (.Values.platform.keycloak.url | trimSuffix "/") (include "module.realm" .)) -}}
{{- end -}}

{{- define "module.handoffSecretName" -}}
{{- .Values.sso.handoffSecretName | default (printf "tenant--%s--keycloak-client-%s" (include "module.slug" .) .Values.sso.clientId) -}}
{{- end -}}

{{- define "module.dbName" -}}
{{- .Values.database.name | default (printf "%s_%s" (.Values.database.namePrefix | default .Values.module.name | replace "-" "") (include "module.slug" . | replace "-" "_")) -}}
{{- end -}}
{{- define "module.dbUser" -}}
{{- .Values.database.user | default (include "module.dbName" .) -}}
{{- end -}}
{{- define "module.dbHost" -}}
{{- required "database.host is required (database hostname or IP from the fleet: Flexible Server FQDN or Cloud SQL private IP)" .Values.database.host -}}
{{- end -}}

{{/* Gateway OpenAI-compatible base (agents connection): <agents.url or http://gateway.<ns>.svc:<port>> */}}
{{- define "module.agentsUrl" -}}
{{- .Values.agents.url | default (printf "http://gateway.%s.svc:%v" (include "module.namespace" .) .Values.agents.port) | trimSuffix "/" -}}
{{- end -}}

{{- define "module.backupBucket" -}}
{{- .Values.backup.bucket | default .Values.sidecar.backupBucket -}}
{{- end -}}
{{- define "module.backupPrefix" -}}
{{- .Values.backup.prefix | default (printf "%s/modules/%s" (include "module.slug" .) .Values.module.name) -}}
{{- end -}}
{{/* Object-URL prefix of the module backups (plan unit A3): az://<account>/<container>/<prefix> when
     backup.bucket is an object URL, gs://<bucket>/<prefix> for a bare GCS bucket name. */}}
{{- define "module.backupPrefixUrl" -}}
{{- $b := include "module.backupBucket" . -}}
{{- if contains "://" $b -}}
{{- printf "%s/%s" (trimSuffix "/" $b) (include "module.backupPrefix" .) -}}
{{- else -}}
{{- printf "gs://%s/%s" $b (include "module.backupPrefix" .) -}}
{{- end -}}
{{- end -}}

{{/* Key Vault secret name for a logical name (plan unit A1, the axle-spoke.kvName rule): the slug segment is dropped
     (tenancy is the vault) and the KEY is written with dashes; slugs, servers and groups never contain underscores, so
     the mapping is exact both ways (services/control-api/src/cloud/names.js is the reference implementation). */}}
{{- define "module.kvName" -}}
{{- $n := . -}}
{{- $n = regexReplaceAll "^tenant--[a-z0-9-]+--" $n "tenant--" -}}
{{- $n = regexReplaceAll "^int--([a-z0-9-]+)--[a-z0-9-]+--" $n "int--${1}--" -}}
{{- $n | replace "_" "-" -}}
{{- end -}}

{{/* ExternalSecret remoteRef.key for a module secret: <secrets.namePrefix><KEY> (default tenant--<slug>--<KEY>,
     PRD T5) on gcp; the Key Vault name on azure (module.kvName). */}}
{{- define "module.secretRef" -}}
{{- $prefix := .root.Values.secrets.namePrefix | default (printf "tenant--%s--" (include "module.slug" .root)) -}}
{{- $logical := printf "%s%s" $prefix .name -}}
{{- if eq (include "module.cloudProvider" .root) "azure" -}}
{{- include "module.kvName" $logical -}}
{{- else -}}
{{- $logical -}}
{{- end -}}
{{- end -}}

{{/*
Kubernetes Secret holding the OIDC client secret (key clientSecret). With the
hub hand-off the ExternalSecret <fullname>-oidc copies it in; without it (hub:
the realm bootstrap writes the client Secret into this namespace) the
Deployment reads sso.handoffSecretName directly.
*/}}
{{- define "module.oidcSecretName" -}}
{{- if .Values.secrets.hubHandoff.enabled -}}
{{- include "module.fullname" . }}-oidc
{{- else -}}
{{- required "sso.handoffSecretName is required when secrets.hubHandoff.enabled=false (the client Secret in this namespace)" .Values.sso.handoffSecretName -}}
{{- end -}}
{{- end -}}

{{/*
Fail-closed validation for the hub Chat profile (PRD F5, F22, N15).
Ensures no spoke gateway or RAG connection is attached, SSO and offline mode
stay on, persistent config stays off, and JWT_EXPIRES_IN is bounded by
hub.maxSessionSeconds (<= hub realm ssoSessionIdleTimeout).
*/}}
{{- define "module.hubValidate" -}}
{{- $h := .Values.hub -}}
{{- if .Values.agents.enabled -}}
{{- fail "hub.enabled cannot be combined with agents.enabled (hub Chat has no spoke gateway connection)" -}}
{{- end -}}
{{- if .Values.rag.enabled -}}
{{- fail "hub.enabled cannot be combined with rag.enabled (hub Chat has no spoke RAG connection)" -}}
{{- end -}}
{{- if not .Values.sso.enabled -}}
{{- fail "hub.enabled requires sso.enabled=true" -}}
{{- end -}}
{{- if .Values.openWebui.persistentConfig -}}
{{- fail "hub.enabled requires openWebui.persistentConfig=false (settings apply from env on every start, N15)" -}}
{{- end -}}
{{- if not .Values.openWebui.offline -}}
{{- fail "hub.enabled requires openWebui.offline=true (F22)" -}}
{{- end -}}
{{- if not $h.allowedGroup -}}
{{- fail "hub.allowedGroup must be non-empty when hub.enabled=true" -}}
{{- end -}}
{{- if not $h.adminGroup -}}
{{- fail "hub.adminGroup must be non-empty when hub.enabled=true" -}}
{{- end -}}
{{- $dur := toString ($h.sessionExpiresIn | default "") -}}
{{- if not (regexMatch "^[1-9][0-9]*(s|m|h|d)$" $dur) -}}
{{- fail (printf "hub.sessionExpiresIn must be a positive duration like 12h, 720m, or 43200s (got %q)" $dur) -}}
{{- end -}}
{{- $last := int (sub (len $dur) 1) -}}
{{- $unit := substr $last (len $dur) $dur -}}
{{- $num := atoi (substr 0 $last $dur) -}}
{{- $mult := get (dict "s" 1 "m" 60 "h" 3600 "d" 86400) $unit -}}
{{- $secs := mul $num $mult -}}
{{- $max := int ($h.maxSessionSeconds | default 43200) -}}
{{- if or (le $max 0) (gt $secs $max) -}}
{{- fail (printf "hub.sessionExpiresIn (%s = %d s) must be <= hub.maxSessionSeconds (%d s, hub realm ssoSessionIdleTimeout)" $dur $secs $max) -}}
{{- end -}}
{{- end -}}

{{/*
Content-Security-Policy frame-ancestors value for hub Chat. Every configured
hub.frameAncestors entry must be an https:// origin without path, quotes,
spaces, or wildcards. Returns "frame-ancestors 'self'" plus any unique origins.
*/}}
{{- define "module.hubFrameAncestors" -}}
{{- $origins := list "'self'" -}}
{{- range (.Values.hub.frameAncestors | default list | uniq) -}}
{{- if not (and (kindIs "string" .) (regexMatch "^https://[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)*(:[0-9]{1,5})?$" .)) -}}
{{- fail (printf "hub.frameAncestors: %v is not an https:// origin without path (no wildcards)" .) -}}
{{- end -}}
{{- $origins = append $origins . -}}
{{- end -}}
{{- printf "frame-ancestors %s" (join " " $origins) -}}
{{- end -}}

{{/*
Mode of the hub-pipes PostSync Job: "reconcile" when hub.pipes.enabled, "report"
(read-only drift report for hub_admin_assistant) when hub.enabled and
hub.pipes.driftReport.enabled (default true), otherwise empty (render nothing).
Never anything but empty outside hub mode.
*/}}
{{- define "module.hubPipesMode" -}}
{{- $p := .Values.hub.pipes | default dict -}}
{{- $dr := $p.driftReport | default dict -}}
{{- if .Values.hub.enabled -}}
{{- if $p.enabled -}}reconcile
{{- else if ternary $dr.enabled true (hasKey $dr "enabled") -}}report
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
OAUTH_AUTO_REDIRECT value: explicit boolean when set; otherwise true in hub
profile (avoids a second sign-in prompt when opening Hub Chat from Hub Pulse,
axle #96) and false on spokes.
*/}}
{{- define "module.ssoAutoRedirect" -}}
{{- if kindIs "invalid" .Values.sso.autoRedirect -}}
{{- ternary "true" "false" .Values.hub.enabled -}}
{{- else -}}
{{- ternary "true" "false" .Values.sso.autoRedirect -}}
{{- end -}}
{{- end -}}

{{/*
hub.pulsePublicUrl: https:// origin of Hub Pulse, no path, credentials, or
whitespace. Required in hub mode unless hub.signOutRedirectUrl is set.
*/}}
{{- define "module.hubPulsePublicUrl" -}}
{{- $url := trimSuffix "/" (toString (.Values.hub.pulsePublicUrl | default "")) -}}
{{- if not (regexMatch "^https://[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)*(:[0-9]{1,5})?$" $url) -}}
{{- fail (printf "hub.pulsePublicUrl must be an https:// origin without path (got %q)" $url) -}}
{{- end -}}
{{- $url -}}
{{- end -}}

{{/*
WEBUI_AUTH_SIGNOUT_REDIRECT_URL for hub Chat: validates explicit https:// URL
without embedded credentials or whitespace/quotes; defaults to Hub Pulse
/api/auth/federated-logout so Chat sign-out also ends the Pulse session.
*/}}
{{- define "module.hubSignOutRedirectUrl" -}}
{{- $override := toString (.Values.hub.signOutRedirectUrl | default "") -}}
{{- if $override -}}
{{- if not (regexMatch "^https://[^/@[:space:]\"']+(/[^[:space:]\"']*)?$" $override) -}}
{{- fail (printf "hub.signOutRedirectUrl must be an https:// URL without credentials or whitespace (got %q)" $override) -}}
{{- end -}}
{{- $override -}}
{{- else -}}
{{- printf "%s/api/auth/federated-logout" (include "module.hubPulsePublicUrl" .) -}}
{{- end -}}
{{- end -}}

{{/*
Fail-closed validation for hub.pipes (in-cluster PostSync Pipe reconciler).
Always called so enabling hub.pipes on a spoke install fails render immediately.
*/}}
{{- define "module.hubPipesValidate" -}}
{{- $p := .Values.hub.pipes | default dict -}}
{{- if $p.enabled -}}
{{- if not .Values.hub.enabled -}}
{{- fail "hub.pipes.enabled requires hub.enabled=true (Hub Chat pipes are hub-only)" -}}
{{- end -}}
{{- $door := toString ($p.door | default "openwebui") -}}
{{- if not (regexMatch "^[a-z][a-z0-9-]{0,40}$" $door) -}}
{{- fail (printf "hub.pipes.door must match ^[a-z][a-z0-9-]{0,40}$ (got %q)" $door) -}}
{{- end -}}
{{- $maxQueue := int (ternary $p.maxQueueSeconds 900 (and (hasKey $p "maxQueueSeconds") (ne $p.maxQueueSeconds nil))) -}}
{{- if or (lt $maxQueue 1) (gt $maxQueue 1800) -}}
{{- fail (printf "hub.pipes.maxQueueSeconds must be 1..1800 (got %d)" $maxQueue) -}}
{{- end -}}
{{- $pipeMaxTurn := int (ternary $p.maxTurnSeconds 900 (and (hasKey $p "maxTurnSeconds") (ne $p.maxTurnSeconds nil))) -}}
{{- if or (lt $pipeMaxTurn 1) (gt $pipeMaxTurn 3600) -}}
{{- fail (printf "hub.pipes.maxTurnSeconds must be 1..3600 (got %d)" $pipeMaxTurn) -}}
{{- end -}}
{{- $waitBuf := int (ternary $p.waitBufferSeconds 60 (and (hasKey $p "waitBufferSeconds") (ne $p.waitBufferSeconds nil))) -}}
{{- if or (lt $waitBuf 0) (gt $waitBuf 600) -}}
{{- fail (printf "hub.pipes.waitBufferSeconds must be 0..600 (got %d)" $waitBuf) -}}
{{- end -}}
{{- $pollInterval := float64 (ternary $p.pollIntervalSeconds 2 (and (hasKey $p "pollIntervalSeconds") (ne $p.pollIntervalSeconds nil))) -}}
{{- if or (le $pollInterval 0.0) (gt $pollInterval 60.0) -}}
{{- fail (printf "hub.pipes.pollIntervalSeconds must be > 0 and <= 60 (got %v)" $pollInterval) -}}
{{- end -}}
{{- $ha := $p.hubAgents | default dict -}}
{{- if $ha.enabled -}}
{{- $personas := $ha.personas | default list -}}
{{- if eq (len $personas) 0 -}}
{{- fail "hub.pipes.hubAgents.personas must be non-empty when hub.pipes.hubAgents.enabled=true" -}}
{{- end -}}
{{- if gt (len $personas) 32 -}}
{{- fail "hub.pipes.hubAgents.personas may list at most 32 entries" -}}
{{- end -}}
{{- $seen := dict -}}
{{- range $idx, $entry := $personas -}}
{{- $pid := toString ($entry.id | default "") -}}
{{- if not (regexMatch "^[a-z][a-z0-9-]{0,40}$" $pid) -}}
{{- fail (printf "hub.pipes.hubAgents.personas[%d].id is invalid (%q)" $idx $pid) -}}
{{- end -}}
{{- if hasKey $seen $pid -}}
{{- fail (printf "hub.pipes.hubAgents.personas duplicates persona %q" $pid) -}}
{{- end -}}
{{- $_ := set $seen $pid true -}}
{{- $name := toString ($entry.name | default $pid) -}}
{{- if or (eq $name "") (gt (len $name) 80) -}}
{{- fail (printf "hub.pipes.hubAgents.personas[%d].name must be 1..80 characters" $idx) -}}
{{- end -}}
{{- $desc := toString ($entry.description | default "") -}}
{{- if gt (len $desc) 240 -}}
{{- fail (printf "hub.pipes.hubAgents.personas[%d].description must be <= 240 characters" $idx) -}}
{{- end -}}
{{- end -}}
{{- $maxTurn := int ($ha.maxTurnSeconds | default 600) -}}
{{- $reqTimeout := int ($ha.requestTimeoutSeconds | default 660) -}}
{{- if or (lt $maxTurn 10) (gt $maxTurn 900) -}}
{{- fail (printf "hub.pipes.hubAgents.maxTurnSeconds must be 10..900 (got %d)" $maxTurn) -}}
{{- end -}}
{{- if lt $reqTimeout $maxTurn -}}
{{- fail (printf "hub.pipes.hubAgents.requestTimeoutSeconds (%d) must be >= maxTurnSeconds (%d)" $reqTimeout $maxTurn) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/* Rendered JSON config mounted at /pipes/pipes-config.json for the PostSync hub-pipes Job. */}}
{{- define "module.hubPipesConfigJson" -}}
{{- $p := .Values.hub.pipes | default dict -}}
{{- if ne (include "module.hubPipesMode" .) "reconcile" -}}
{{- $dr := $p.driftReport | default dict -}}
{{- dict "reportOnly" true "failOnStale" (eq ($dr.failOnStale | default false) true) | toPrettyJson -}}
{{- else -}}
{{- $ca := .Values.hub.controlApi | default dict -}}
{{- $caNs := $ca.namespace | default .Values.platform.namespace -}}
{{- $caPort := $ca.port | default 8080 -}}
{{- $defaultUrl := printf "http://control-api.%s.svc.cluster.local:%v" $caNs $caPort -}}
{{- $ha := $p.hubAgents | default dict -}}
{{- $personas := list -}}
{{- range ($ha.personas | default list) -}}
{{- $item := dict "id" (toString .id) "name" (toString (.name | default .id)) -}}
{{- if .description }}{{- $_ := set $item "description" (toString .description) -}}{{- end -}}
{{- $personas = append $personas $item -}}
{{- end -}}
{{- $cfg := dict
      "requireAdmin" (eq ($p.requireAdmin | default false) true)
      "door" (toString ($p.door | default "openwebui"))
      "signInUrl" (toString ($p.signInUrl | default "/oauth/oidc/login"))
      "controlApiUrl" (($p.controlApiUrl | default $defaultUrl) | trimSuffix "/")
      "adminGroup" (toString (.Values.hub.allowedGroup | default "hub-admins"))
      "maxQueueSeconds" (int (ternary $p.maxQueueSeconds 900 (and (hasKey $p "maxQueueSeconds") (ne $p.maxQueueSeconds nil))))
      "maxTurnSeconds" (int (ternary $p.maxTurnSeconds 900 (and (hasKey $p "maxTurnSeconds") (ne $p.maxTurnSeconds nil))))
      "waitBufferSeconds" (int (ternary $p.waitBufferSeconds 60 (and (hasKey $p "waitBufferSeconds") (ne $p.waitBufferSeconds nil))))
      "pollIntervalSeconds" (float64 (ternary $p.pollIntervalSeconds 2 (and (hasKey $p "pollIntervalSeconds") (ne $p.pollIntervalSeconds nil))))
      "hubAgents" (dict
        "enabled" (eq ($ha.enabled | default false) true)
        "prune" (ternary ($ha.prune) true (hasKey $ha "prune"))
        "maxTurnSeconds" (int ($ha.maxTurnSeconds | default 600))
        "requestTimeoutSeconds" (int ($ha.requestTimeoutSeconds | default 660))
        "personas" $personas
      ) -}}
{{- $cfg | toPrettyJson -}}
{{- end -}}
{{- end -}}

{{- define "module.labels" -}}
app.kubernetes.io/name: {{ include "module.fullname" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.Version | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
axle.dev/layer: module
axle.dev/module: {{ .Values.module.name }}
{{ .Values.tenant.labelKeys.tenant }}: {{ include "module.slug" . | quote }}
{{ .Values.tenant.labelKeys.profile }}: {{ include "module.profile" . | quote }}
{{- end -}}

{{/* Selector labels. Usage: include "module.selector" (dict "root" . "component" "open-webui") */}}
{{- define "module.selector" -}}
app.kubernetes.io/name: {{ include "module.fullname" .root }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
axle.dev/component: {{ .component }}
{{- end -}}

{{- define "module.hookLabels" -}}
axle.dev/module-hook: "true"
axle.dev/cloudsql-client: "true"
{{- end -}}

{{- define "module.nsPeer" -}}
- namespaceSelector:
    matchLabels:
      kubernetes.io/metadata.name: {{ .namespace | quote }}
{{- with .podLabels }}
  podSelector:
    matchLabels:
      {{- toYaml . | nindent 6 }}
{{- end }}
{{- end -}}

{{- define "module.wave" -}}
argocd.argoproj.io/sync-wave: {{ . | quote }}
{{- end -}}

{{/* Pod security context. Usage: include "module.podSecurityContext" . (uid 1000, hooks) or
     include "module.podSecurityContextAs" (dict "uid" 2000) for an image with another user. */}}
{{- define "module.podSecurityContext" -}}
{{- include "module.podSecurityContextAs" (dict "uid" 1000) -}}
{{- end -}}
{{- define "module.podSecurityContextAs" -}}
runAsNonRoot: true
runAsUser: {{ .uid }}
runAsGroup: {{ .uid }}
fsGroup: {{ .uid }}
fsGroupChangePolicy: OnRootMismatch
seccompProfile:
  type: RuntimeDefault
{{- end -}}

{{/* Usage: include "module.containerSecurityContext" (dict "readOnly" true) [+ "uid" 2000] */}}
{{- define "module.containerSecurityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: {{ .readOnly }}
runAsNonRoot: true
runAsUser: {{ .uid | default 1000 }}
runAsGroup: {{ .uid | default 1000 }}
privileged: false
capabilities:
  drop:
    - ALL
seccompProfile:
  type: RuntimeDefault
{{- end -}}

{{- define "module.requireDigest" -}}
{{- if not (regexMatch "@sha256:[a-fA-F0-9]{64}$" .image) -}}
{{- fail (printf "%s must be pinned by digest (@sha256:<64 hex>), got %q" .name .image) -}}
{{- end -}}
{{- end -}}

{{/* Database env block for the hook Jobs (libpq: PGSSLMODE from module.dbSslMode). */}}
{{- define "module.dbEnv" -}}
{{- include "module.dbEnvWith" (dict "root" . "sslMode" (include "module.dbSslMode" .)) -}}
{{- end -}}

{{/*
Database env block with an explicit PGSSLMODE. node-postgres reads PGSSLMODE
when the client config carries no ssl option: "require" verifies the chain
(fails on Cloud SQL's Google-CA certificate on a private IP), "no-verify"
keeps TLS on without verification. libpq (psql, pg_dump) rejects "no-verify".
PGSSLROOTCERT names the mounted CA bundle when database.sslCa is set (libpq;
node-postgres ignores it, see module.dbNodeCaEnv).
Usage: include "module.dbEnvWith" (dict "root" . "sslMode" "no-verify")
*/}}
{{- define "module.dbEnvWith" -}}
{{- $r := .root }}
- name: PGHOST
  value: {{ include "module.dbHost" $r | quote }}
- name: PGPORT
  value: {{ $r.Values.database.port | quote }}
- name: PGDATABASE
  value: {{ include "module.dbName" $r | quote }}
- name: PGUSER
  value: {{ include "module.dbUser" $r | quote }}
- name: PGPASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ include "module.fullname" $r }}-db
      key: password
- name: PGSSLMODE
  value: {{ .sslMode | quote }}
{{- with include "module.dbCaPath" $r }}
- name: PGSSLROOTCERT
  value: {{ . | quote }}
{{- end }}
{{- end -}}

{{/*
Database TLS (plan unit A5): database.sslMode (libpq names), else require on gcp
(Cloud SQL presents a Google-CA certificate on a private IP: TLS on, chain not
verified) and verify-full on azure (Flexible Server presents a public-CA
certificate for its FQDN). verify-ca and verify-full need database.sslCa.
*/}}
{{- define "module.dbSslMode" -}}
{{- $m := .Values.database.sslMode | default (ternary "verify-full" "require" (eq (include "module.cloudProvider" .) "azure")) -}}
{{- if and (hasPrefix "verify-" $m) (not .Values.database.sslCa) -}}
{{- fail (printf "database.sslMode %s needs database.sslCa (PEM CA bundle, Terraform output postgres_ca_bundle)" $m) -}}
{{- end -}}
{{- $m -}}
{{- end -}}

{{/* "true" when the server certificate is verified (sslMode verify-ca or verify-full). */}}
{{- define "module.dbVerify" -}}
{{- if hasPrefix "verify-" (include "module.dbSslMode" .) }}true{{ end -}}
{{- end -}}

{{/* Path of the database CA bundle (database.sslCa, ConfigMap module-<name>-db-ca); empty without one. */}}
{{- define "module.dbCaPath" -}}
{{- if .Values.database.sslCa }}/etc/axle/db-ca/ca.crt{{ end -}}
{{- end -}}

{{/* Node.js clients (node-postgres): the CA bundle joins the default trust store. Empty without database.sslCa. */}}
{{- define "module.dbNodeCaEnv" -}}
{{- with include "module.dbCaPath" . -}}
- name: NODE_EXTRA_CA_CERTS
  value: {{ . | quote }}
{{- end -}}
{{- end -}}

{{/* Volume mount and volume for the CA bundle; empty without database.sslCa, so callers wrap them
     in a with block and nindent the result. */}}
{{- define "module.dbCaVolumeMount" -}}
{{- if .Values.database.sslCa -}}
- name: db-ca
  mountPath: /etc/axle/db-ca
  readOnly: true
{{- end -}}
{{- end -}}
{{- define "module.dbCaVolume" -}}
{{- if .Values.database.sslCa -}}
- name: db-ca
  configMap:
    name: {{ include "module.fullname" . }}-db-ca
{{- end -}}
{{- end -}}

{{/* Scheduling from the profile (regulated: gVisor + dedicated pool). */}}
{{- define "module.scheduling" -}}
{{- $p := include "module.profileValues" . | fromYaml }}
{{- with $p.runtimeClassName }}
runtimeClassName: {{ . }}
{{- end }}
{{- with $p.nodeSelector }}
nodeSelector:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with $p.tolerations }}
tolerations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}

{{/* Cloud provider (plan unit A2): cloud.provider, else secrets.provider (the shared spoke values), else gcp. */}}
{{- define "module.cloudProvider" -}}
{{- $p := .Values.cloud.provider | default .Values.secrets.provider | default "gcp" -}}
{{- if not (has $p (list "gcp" "azure")) }}{{ fail (printf "cloud.provider must be gcp or azure, got %q" $p) }}{{ end -}}
{{- $p -}}
{{- end -}}

{{/* Pod label the Azure workload-identity webhook keys on (projects the federated token); empty on gcp. */}}
{{- define "module.identityPodLabels" -}}
{{- if eq (include "module.cloudProvider" .) "azure" -}}azure.workload.identity/use: "true"{{- end -}}
{{- end -}}

{{/* Env for containers that mint cloud tokens (identity-token.sh, the builder and indexer images); empty on gcp. */}}
{{- define "module.identityEnv" -}}
{{- if eq (include "module.cloudProvider" .) "azure" -}}
- name: AXLE_CLOUD_PROVIDER
  value: azure
{{- end -}}
{{- end -}}

{{/* "true" when the module reaches Keycloak in-cluster (plan unit A9): with split-horizon DNS (axle-platform
     edge.splitHorizon) the public Keycloak hostname resolves to its Service, so the egress rule names the Keycloak
     pods. network.keycloak.inCluster, null = cloud.provider azure. */}}
{{- define "module.keycloakInCluster" -}}
{{- $v := .Values.network.keycloak.inCluster -}}
{{- if kindIs "invalid" $v }}{{ $v = eq (include "module.cloudProvider" .) "azure" }}{{ end -}}
{{- if $v }}true{{ end -}}
{{- end -}}

{{/* "true" when a Keycloak egress rule renders: in-cluster, or network.keycloak.cidrs set. */}}
{{- define "module.keycloakOn" -}}
{{- if or (include "module.keycloakInCluster" .) .Values.network.keycloak.cidrs }}true{{ end -}}
{{- end -}}

{{/* Egress rule to Keycloak (OIDC discovery, token, userinfo): the Keycloak pods on network.keycloak.httpsPort
     in-cluster, else network.keycloak.cidrs (the edge address) on network.keycloak.port. */}}
{{- define "module.keycloakEgress" -}}
{{- $k := .Values.network.keycloak -}}
{{- if include "module.keycloakInCluster" . -}}
- to:
    {{- include "module.nsPeer" (dict "namespace" $k.namespace "podLabels" $k.podLabels) | nindent 4 }}
  ports:
    - port: {{ $k.httpsPort }}
      protocol: TCP
{{- else -}}
- to:
    {{- range $k.cidrs }}
    - ipBlock:
        cidr: {{ . }}
    {{- end }}
  ports:
    - port: {{ $k.port }}
      protocol: TCP
{{- end -}}
{{- end -}}
