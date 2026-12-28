{{/*
Helpers for module-mattermost. Key names mirror axle-spoke so the fleet's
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
{{- .Values.sso.realm | default (printf "client-%s" (include "module.slug" .)) -}}
{{- end -}}

{{- define "module.issuer" -}}
{{- .Values.sso.issuer | default (printf "%s/realms/%s" (.Values.platform.keycloak.url | trimSuffix "/") (include "module.realm" .)) -}}
{{- end -}}

{{- define "module.handoffSecretName" -}}
{{- .Values.sso.handoffSecretName | default (printf "tenant--%s--keycloak-client-%s" (include "module.slug" .) .Values.sso.clientId) -}}
{{- end -}}

{{- define "module.mailHandoffSecretName" -}}
{{- .Values.mail.handoffSecretName | default (printf "tenant--%s--mail" (include "module.slug" .)) -}}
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

{{/* ExternalSecret remoteRef.key for a tenant-scoped secret: the Secret Manager name tenant--<slug>--<KEY> on gcp
     (PRD T5), the Key Vault name on azure (module.kvName). */}}
{{- define "module.secretRef" -}}
{{- $logical := printf "tenant--%s--%s" (include "module.slug" .root) .name -}}
{{- if eq (include "module.cloudProvider" .root) "azure" -}}
{{- include "module.kvName" $logical -}}
{{- else -}}
{{- $logical -}}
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

{{/* Selector labels. Usage: include "module.selector" (dict "root" . "component" "mattermost") */}}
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

{{/* authLink renders while the module is active, enabled and the map is not empty. */}}
{{- define "module.authLinkEnabled" -}}
{{- if and .Values.authLink.enabled (gt (len .Values.authLink.users) 0) (eq (include "module.state" .) "active") }}true{{ end -}}
{{- end -}}

{{/* Stamp of the auth-link map for the pod template: the server rolls (and drops its user cache)
     whenever the map or the accepted sources change; hooks alone leave the Application Synced. */}}
{{- define "module.authLinkStamp" -}}
{{- if include "module.authLinkEnabled" . -}}
{{- printf "%s|%s" (.Values.authLink.users | toJson) (.Values.authLink.fromServices | toJson) | sha256sum | trunc 16 -}}
{{- end -}}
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
