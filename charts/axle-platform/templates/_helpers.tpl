{{/*
Common helpers for axle-platform.
*/}}

{{- define "axle-platform.name" -}}
{{- .Values.namePrefix | default "axle" | trunc 40 | trimSuffix "-" -}}
{{- end -}}

{{- define "axle-platform.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.Version | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
axle.dev/layer: core
{{- end -}}

{{/*
namespaceSelector that matches every tenant namespace: the tenant label exists.
GKE Autopilot appends an exclusion for kube-system; that is expected.
*/}}
{{- define "axle-platform.tenantNamespaceSelector" -}}
namespaceSelector:
  matchExpressions:
    - key: {{ .Values.tenant.tenantLabelKey | quote }}
      operator: Exists
{{- end -}}

{{/*
NetworkPolicy peer that matches every tenant namespace.
*/}}
{{- define "axle-platform.tenantNamespacePeer" -}}
- namespaceSelector:
    matchExpressions:
      - key: {{ .Values.tenant.tenantLabelKey | quote }}
        operator: Exists
{{- end -}}

{{/*
resourceRules for bare Pods plus the workload kinds carrying a pod template.
*/}}
{{- define "axle-platform.podAndWorkloadRules" -}}
- apiGroups: [""]
  apiVersions: ["v1"]
  operations: ["CREATE", "UPDATE"]
  resources: ["pods"]
{{- range $group, $resources := .Values.admission.workloadKinds }}
- apiGroups: [{{ $group | quote }}]
  apiVersions: ["*"]
  operations: ["CREATE", "UPDATE"]
  resources:
{{- range $resources }}
    - {{ . | quote }}
{{- end }}
{{- end }}
{{- end -}}

{{/*
CEL variables that normalise Pod, workload, and CronJob objects to a pod spec
and pod metadata. Reused by every workload policy.
*/}}
{{- define "axle-platform.podSpecVariables" -}}
- name: podSpec
  expression: >-
    object.kind == 'Pod' ? object.spec :
    object.kind == 'CronJob' ? object.spec.jobTemplate.spec.template.spec :
    object.spec.template.spec
- name: podMeta
  expression: >-
    object.kind == 'Pod' ? object.metadata :
    object.kind == 'CronJob' ? object.spec.jobTemplate.spec.template.metadata :
    (has(object.spec.template.metadata) ? object.spec.template.metadata : {})
- name: podAnnotations
  expression: >-
    has(variables.podMeta.annotations) ? variables.podMeta.annotations : {}
- name: initContainers
  expression: >-
    has(variables.podSpec.initContainers) ? variables.podSpec.initContainers : []
- name: ephemeralContainers
  expression: >-
    has(variables.podSpec.ephemeralContainers) ? variables.podSpec.ephemeralContainers : []
- name: allContainers
  expression: >-
    variables.podSpec.containers + variables.initContainers + variables.ephemeralContainers
- name: schedulableContainers
  expression: >-
    variables.podSpec.containers + variables.initContainers
{{- end -}}

{{/*
Standard binding for a policy. Usage:
  include "axle-platform.tenantBinding" (dict "root" . "policy" "<policy name>")
*/}}
{{- define "axle-platform.tenantBinding" -}}
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata:
  name: {{ .policy }}
  labels:
    {{- include "axle-platform.labels" .root | nindent 4 }}
spec:
  policyName: {{ .policy }}
  validationActions:
    {{- toYaml .root.Values.admission.validationActions | nindent 4 }}
  matchResources:
    {{- include "axle-platform.tenantNamespaceSelector" .root | nindent 4 }}
{{- end -}}

{{/* ExternalSecret remoteRef prefixes a tenant namespace may reference: an explicit admission.externalSecrets.allowedPrefixes
     wins, else the cloud.provider default (plan unit A1). Returns a JSON array. */}}
{{- define "axle-platform.externalSecretPrefixes" -}}
{{- $es := .Values.admission.externalSecrets -}}
{{- if $es.allowedPrefixes -}}
{{- toJson $es.allowedPrefixes -}}
{{- else -}}
{{- $provider := .Values.cloud.provider | default "gcp" -}}
{{- $byProvider := $es.allowedPrefixesByProvider | default dict -}}
{{- $list := index $byProvider $provider -}}
{{- if not $list }}{{ fail (printf "admission.externalSecrets.allowedPrefixesByProvider has no entry for cloud.provider %q" $provider) }}{{ end -}}
{{- toJson $list -}}
{{- end -}}
{{- end -}}

{{/* HTTPS listeners of the shared Gateway on agc/ngf (plan unit A4), as a JSON list of {name, hostname, secret}:
     <domain>, *.<domain> (listener edge.listeners.https.name), *.<slug>.<domain> per tenant, then every external
     hostname and site custom domain. Fails on duplicates, wildcards outside the zone and more listeners than a
     Gateway may carry (64 with the :80 one, Gateway API; AGC allows 200 per AGC and 100 certificates). */}}
{{- define "axle-platform.edgeListeners" -}}
{{- $e := .Values.edge -}}
{{- $domain := required "edge.domain is required when edge.flavor is agc or ngf" $e.domain -}}
{{- $p := $e.tls.secretPrefix -}}
{{- $l := list (dict "name" "https-apex" "hostname" $domain "secret" (printf "%sapex" $p)) -}}
{{- $l = append $l (dict "name" $e.listeners.https.name "hostname" (printf "*.%s" $domain) "secret" (printf "%swildcard" $p)) -}}
{{- range $e.tenantSlugs -}}
{{- if not (regexMatch "^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$" .) }}{{ fail (printf "edge.tenantSlugs entry %q is not a DNS label" .) }}{{ end -}}
{{- $l = append $l (dict "name" (printf "https-t-%s" .) "hostname" (printf "*.%s.%s" . $domain) "secret" (printf "%st-%s" $p .)) -}}
{{- end -}}
{{- range concat ($e.externalHostnames | default list) ($e.siteCustomDomains | default list) -}}
{{- if not (regexMatch "^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$" .) }}{{ fail (printf "edge external hostname %q must be a lower-case DNS name without wildcard (HTTP-01 validates exact names only)" .) }}{{ end -}}
{{- $l = append $l (dict "name" (printf "https-h-%s" .) "hostname" . "secret" (printf "%sh-%s" $p .)) -}}
{{- end -}}
{{- $seen := dict -}}
{{- range $l -}}
{{- if hasKey $seen .hostname }}{{ fail (printf "edge listener hostname %q is listed twice (tenantSlugs, externalHostnames, siteCustomDomains)" .hostname) }}{{ end -}}
{{- $_ := set $seen .hostname true -}}
{{- if gt (len .secret) 253 }}{{ fail (printf "edge listener Secret name for %q exceeds 253 characters" .hostname) }}{{ end -}}
{{- end -}}
{{- if gt (len $l) 63 }}{{ fail (printf "edge: %d https listeners plus :80 exceed the 64 listeners a Gateway may carry; split tenants across Gateways" (len $l)) }}{{ end -}}
{{- toJson $l -}}
{{- end -}}
