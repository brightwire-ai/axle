{{/*
Helpers for module-planka. Key names mirror axle-spoke so the fleet's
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

{{/* Hub hand-off Secret carrying the platform relay values (docs/runbooks/platform-mail.md). */}}
{{- define "module.mailHandoffSecretName" -}}
{{- .Values.mail.handoffSecretName | default (printf "tenant--%s--mail" (include "module.slug" .)) -}}
{{- end -}}

{{/*
SMTP_* for the server (values mail.*): the five relay values by secretKeyRef from
Secret module-planka-mail, STARTTLS on the submission port, the module hostname
as the EHLO name. Nothing renders while mail is off (Planka then creates the
notification rows and sends nothing).
*/}}
{{- define "module.mailEnv" -}}
{{- if .Values.mail.enabled }}
{{- $full := include "module.fullname" . }}
{{- range $env, $key := dict "SMTP_HOST" "SMTP_HOST" "SMTP_PORT" "SMTP_PORT" "SMTP_USER" "SMTP_USERNAME" "SMTP_PASSWORD" "SMTP_PASSWORD" "SMTP_FROM" "SMTP_FROM" }}
- name: {{ $env }}
  valueFrom:
    secretKeyRef:
      name: {{ $full }}-mail
      key: {{ $key }}
{{- end }}
- name: SMTP_SECURE
  value: {{ .Values.mail.secure | quote }}
- name: SMTP_NAME
  value: {{ .Values.mail.clientName | default (include "module.hostname" .) | quote }}
{{- end }}
{{- end -}}

{{- define "module.dbName" -}}
{{- .Values.database.name | default (printf "%s_%s" .Values.module.name (include "module.slug" . | replace "-" "_")) -}}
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

{{/* ExternalSecret remoteRef.key for a module secret: the Secret Manager name <secrets.namePrefix><KEY>, default
     tenant--<slug>--<KEY> (PRD T5), on gcp; the Key Vault name on azure (module.kvName). */}}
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

{{/* KSA of the hooks that read or write int--planka--<slug>--* keys (identities, private projects, human API keys):
     identities.serviceAccount.name, else the hook KSA (plan unit A1c: the hub boards' dedicated writer on azure). */}}
{{- define "module.secretsServiceAccountName" -}}
{{- .Values.identities.serviceAccount.name | default (include "module.hookServiceAccountName" .) -}}
{{- end -}}

{{/* Env of scripts/secret-store.sh: SECRETS_PROJECT_ID on gcp, AXLE_KEYVAULT_URL (secrets.azure.vaultUrl: the tenant
     vault, the platform vault for the hub) on azure. Usage: include "module.secretStoreEnv" (dict "root" . "what" "...") */}}
{{- define "module.secretStoreEnv" -}}
{{- if eq (include "module.cloudProvider" .root) "azure" -}}
- name: AXLE_KEYVAULT_URL
  value: {{ required (printf "secrets.azure.vaultUrl is required when %s on azure" .what) .root.Values.secrets.azure.vaultUrl | quote }}
{{- else -}}
- name: SECRETS_PROJECT_ID
  value: {{ required (printf "secrets.projectId is required when %s" .what) .root.Values.secrets.projectId | quote }}
{{- end -}}
{{- end -}}

{{/* KSA for the hook Jobs (hooks.serviceAccountName, default the module ServiceAccount). */}}
{{- define "module.hookServiceAccountName" -}}
{{- .Values.hooks.serviceAccountName | default (include "module.fullname" .) -}}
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

{{/* Selector labels. Usage: include "module.selector" (dict "root" . "component" "planka") */}}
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

{{- define "module.podSecurityContext" -}}
runAsNonRoot: true
runAsUser: 1000
runAsGroup: 1000
fsGroup: 1000
fsGroupChangePolicy: OnRootMismatch
seccompProfile:
  type: RuntimeDefault
{{- end -}}

{{- define "module.containerSecurityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: {{ .readOnly }}
runAsNonRoot: true
runAsUser: 1000
runAsGroup: 1000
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

{{/* node-postgres PGSSLMODE for the Planka server and its migration: database.appSslMode, else
     verify-full when module.dbSslMode verifies (CA from NODE_EXTRA_CA_CERTS), else no-verify. */}}
{{- define "planka.appSslMode" -}}
{{- .Values.database.appSslMode | default (ternary "verify-full" "no-verify" (eq (include "module.dbVerify" .) "true")) -}}
{{- end -}}

{{/* DATABASE_URL for the Planka server and its migration. The sslmode query is what turns TLS on for the migration:
     Planka's db/knexfile.js passes ssl: false unless KNEX_REJECT_UNAUTHORIZED_SSL_CERTIFICATE is "false", and node-postgres
     lets the connection string's sslmode override that (verify-full verifies against NODE_EXTRA_CA_CERTS). Without it the
     migration spoke plaintext to Azure Flexible Server: "no pg_hba.conf entry ... no encryption" (U17). Sails parses only
     host, port, credentials and path from the URL and keeps reading PGSSLMODE. */}}
{{- define "planka.databaseUrl" -}}
{{- $mode := include "planka.appSslMode" . -}}
{{- printf "postgresql://%s:$(PGPASSWORD)@%s:%v/%s" (include "module.dbUser" .) (include "module.dbHost" .) .Values.database.port (include "module.dbName" .) -}}
{{- if ne $mode "disable" }}?sslmode={{ $mode }}{{ end -}}
{{- end -}}

{{/* knex KNEX_REJECT_UNAUTHORIZED_SSL_CERTIFICATE: database.rejectUnauthorizedTls, else whether module.dbSslMode verifies. */}}
{{- define "planka.rejectUnauthorizedTls" -}}
{{- $v := .Values.database.rejectUnauthorizedTls -}}
{{- if kindIs "invalid" $v }}{{ eq (include "module.dbVerify" .) "true" }}{{ else }}{{ $v }}{{ end -}}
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
