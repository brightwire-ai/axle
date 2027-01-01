{{/*
Helpers for module-docs. Key names mirror axle-spoke so the fleet's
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


{{- define "module.backupBucket" -}}
{{- .Values.backup.bucket | default .Values.sidecar.backupBucket -}}
{{- end -}}
{{- define "module.backupPrefix" -}}
{{- .Values.backup.prefix | default (printf "%s/modules/%s" (include "module.slug" .) .Values.module.name) -}}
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

{{/* Selector labels. Usage: include "module.selector" (dict "root" . "component" "rag-api") */}}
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

{{/* Env for the Cloud Storage sync containers (module-tools sync.sh). */}}
{{- define "docs.syncEnv" -}}
{{- with include "module.identityEnv" .root }}{{ . }}
{{ end -}}
- name: SITE_BUCKET
  value: {{ include "module.docsBucket" .root | quote }}
- name: SITE_PREFIX
  value: {{ .prefix | quote }}
- name: SITE_ROOT
  value: /site
- name: SYNC_INTERVAL_SECONDS
  value: {{ .root.Values.docs.refreshSeconds | quote }}
- name: WAIT_FOR_MANIFEST_SECONDS
  value: {{ .root.Values.docs.waitForManifestSeconds | quote }}
{{- end -}}

{{/* Env for the docs-builder image. Usage: include "docs.buildEnv" (dict "root" . "variant" "private"|"public") */}}
{{- define "docs.buildEnv" -}}
{{- $r := .root }}
{{- $pub := eq .variant "public" }}
{{- with include "module.identityEnv" $r }}{{ . }}
{{ end -}}
- name: HOME
  value: /tmp
- name: DOCS_BUCKET
  value: {{ include "module.docsBucket" $r | quote }}
- name: DOCS_SOURCE_PREFIX
  value: {{ ternary $r.Values.public.sourcePrefix $r.Values.docs.sourcePrefix $pub | quote }}
- name: DOCS_TARGET_PREFIX
  value: {{ ternary $r.Values.public.sitePrefix $r.Values.docs.sitePrefix $pub | quote }}
- name: SITE_VISIBILITY
  value: {{ ternary "public" "private" $pub | quote }}
- name: SITE_TITLE
  value: {{ ternary $r.Values.public.title $r.Values.docs.title $pub | default $r.Values.tenant.displayName | default (include "module.slug" $r) | quote }}
- name: SITE_URL
  value: {{ printf "https://%s" (ternary (include "module.publicHostname" $r) (include "module.hostname" $r) $pub) | quote }}
{{- if $r.Values.docs.brand.bucket }}
- name: BRAND_BUCKET
  value: {{ $r.Values.docs.brand.bucket | quote }}
- name: BRAND_OBJECT
  value: {{ $r.Values.docs.brand.object | quote }}
{{- end }}
- name: FORCE_BUILD
  value: {{ $r.Values.docs.forceBuild | quote }}
- name: BUILDER_IMAGE
  value: {{ $r.Values.builder.image | quote }}
- name: NODE_OPTIONS
  value: {{ $r.Values.builder.nodeOptions | quote }}
- name: DOCS_SOURCE_MAX_OBJECTS
  value: {{ $r.Values.builder.sourceMaxObjects | int64 | quote }}
- name: DOCS_SOURCE_MAX_OBJECT_BYTES
  value: {{ $r.Values.builder.sourceMaxObjectBytes | int64 | quote }}
- name: DOCS_SOURCE_MAX_TOTAL_BYTES
  value: {{ $r.Values.builder.sourceMaxTotalBytes | int64 | quote }}
{{- end -}}

{{/* Pod ServiceAccount: module-docs, or an existing bound KSA (serviceAccount.name) while the
     Terraform tenant_module_names binding for this module is pending (needs-apply). */}}
{{- define "module.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}{{ include "module.fullname" . }}{{- else -}}{{ required "serviceAccount.name is required when serviceAccount.create=false" .Values.serviceAccount.name }}{{- end -}}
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

{{- define "module.publicHostname" -}}
{{- if .Values.public.hostname -}}{{ .Values.public.hostname }}
{{- else if .Values.tenant.hostname -}}{{ printf "%s-public.%s" .Values.module.hostnamePrefix .Values.tenant.hostname }}
{{- end -}}
{{- end -}}

{{- define "module.docsBucket" -}}
{{- required "docs.bucket (tenant docs bucket) is required" .Values.docs.bucket -}}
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
