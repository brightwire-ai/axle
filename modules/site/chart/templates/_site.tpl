{{/*
Site helpers and pod templates for module-site. Two targets share one pod shape:
  init  sync   module-tools sync.sh (once): waits for <prefix>.manifest.json, downloads the tree
  nginx        read-only nginx-unprivileged serving /site/current (dev.conf | prod.conf)
  refresh      module-tools sync.sh (loop): re-syncs when the manifest generation changes
  oauth2-proxy (dev only, sso.enabled) the only path from the edge to nginx; without it nginx fronts the edge
*/}}
{{- define "site.bucket" -}}
{{- required "site.bucket (tenant docs bucket) is required" .Values.site.bucket -}}
{{- end -}}

{{/* Absolute bucket prefix: site.prefix + relative. Usage: include "site.p" (dict "root" . "rel" "dev/") */}}
{{- define "site.p" -}}
{{- printf "%s%s" (.root.Values.site.prefix | trimSuffix "/" | printf "%s/") .rel -}}
{{- end -}}

{{/* Default prod hostname: site.prod.hostname, else www.<tenant.hostname>. */}}
{{- define "site.prodHostname" -}}
{{- if .Values.site.prod.hostname -}}{{ .Values.site.prod.hostname }}
{{- else if .Values.tenant.hostname -}}{{ printf "www.%s" .Values.tenant.hostname }}
{{- end -}}
{{- end -}}

{{/* Canonical prod hostname (plan 3.8.1): site.prod.canonical, else the first custom domain starting with
     "www.", else the first custom domain, else the default hostname. SITE_URL, canonical links, the sitemap
     and every redirect target use it. */}}
{{- define "site.canonicalHostname" -}}
{{- $p := .Values.site.prod -}}
{{- if not (has $p.defaultHostname (list "serve" "redirect")) -}}
{{- fail (printf "site.prod.defaultHostname must be serve or redirect, got %q" $p.defaultHostname) -}}
{{- end -}}
{{- if $p.canonical -}}{{ $p.canonical }}
{{- else if $p.domains -}}
{{- $www := "" -}}
{{- range $p.domains }}{{ if and (not $www) (hasPrefix "www." .) }}{{ $www = . }}{{ end }}{{ end -}}
{{- $www | default (first $p.domains) -}}
{{- else -}}{{ include "site.prodHostname" . }}
{{- end -}}
{{- end -}}

{{/* Hostnames the prod route serves (JSON list): the canonical host, plus the default hostname while
     site.prod.defaultHostname is serve. */}}
{{- define "site.prodServeHostnames" -}}
{{- $c := include "site.canonicalHostname" . -}}
{{- $d := include "site.prodHostname" . -}}
{{- $l := list $c -}}
{{- if and $d (ne $d $c) (eq .Values.site.prod.defaultHostname "serve") }}{{ $l = append $l $d }}{{ end -}}
{{- toJson $l -}}
{{- end -}}

{{/* Hostnames the edge 301-redirects to the canonical host (JSON list): every non-canonical custom domain
     (the apex when www is canonical), plus the default hostname once site.prod.defaultHostname is redirect. */}}
{{- define "site.prodRedirectHostnames" -}}
{{- $c := include "site.canonicalHostname" . -}}
{{- $d := include "site.prodHostname" . -}}
{{- $l := list -}}
{{- range .Values.site.prod.domains }}{{ if ne . $c }}{{ $l = append $l . }}{{ end }}{{ end -}}
{{- if and $d (ne $d $c) (eq .Values.site.prod.defaultHostname "redirect") }}{{ $l = append $l $d }}{{ end -}}
{{- toJson $l -}}
{{- end -}}

{{/* "true" when the dev nginx pod is labelled axle.dev/agent-reachable (WR16): agentTools.enabled when it is a
     bool, else true (dev is public and noindex by default, so the gateway's browser reaches it in-namespace
     even with SSO off). Explicit false turns it off. Dev only. */}}
{{- define "site.agentReachable" -}}
{{- $e := .Values.agentTools.enabled -}}
{{- if not (kindIs "bool" $e) }}{{ $e = true }}{{ end -}}
{{- if and $e .Values.site.dev.enabled }}true{{ end -}}
{{- end -}}

{{/* Component name per target: site-dev | site-prod */}}
{{- define "site.component" -}}site-{{ . }}{{- end -}}

{{- define "site.sitePrefix" -}}
{{- $t := index .root.Values.site .target -}}
{{- include "site.p" (dict "root" .root "rel" $t.sitePrefix) -}}
{{- end -}}

{{/* Env for the Cloud Storage sync containers (module-tools sync.sh). */}}
{{- define "site.syncEnv" -}}
{{- with include "module.identityEnv" .root }}{{ . }}
{{ end -}}
- name: SITE_BUCKET
  value: {{ include "site.bucket" .root | quote }}
- name: SITE_PREFIX
  value: {{ include "site.sitePrefix" (dict "root" .root "target" .target) | quote }}
- name: SITE_ROOT
  value: /site
- name: SYNC_INTERVAL_SECONDS
  value: {{ .root.Values.site.refreshSeconds | quote }}
- name: WAIT_FOR_MANIFEST_SECONDS
  value: {{ .root.Values.site.waitForManifestSeconds | quote }}
{{- end -}}

{{/* Env for the site-builder image. Usage: include "site.buildEnv" (dict "root" . "target" "dev"|"prod") */}}
{{- define "site.buildEnv" -}}
{{- $r := .root }}
{{- $prod := eq .target "prod" }}
{{- $s := $r.Values.site }}
{{- with include "module.identityEnv" $r }}{{ . }}
{{ end -}}
- name: HOME
  value: /tmp
- name: SITE_BUCKET
  value: {{ include "site.bucket" $r | quote }}
- name: SITE_TARGET
  value: {{ .target | quote }}
- name: SITE_SOURCE_PREFIX
  value: {{ include "site.p" (dict "root" $r "rel" $s.dev.sourcePrefix) | quote }}
- name: SITE_TARGET_PREFIX
  value: {{ include "site.sitePrefix" (dict "root" $r "target" .target) | quote }}
- name: EMAIL_PREFIX
  value: {{ include "site.p" (dict "root" $r "rel" $s.emailPrefix) | quote }}
{{- if $prod }}
- name: RELEASE_MARKER
  value: {{ include "site.p" (dict "root" $r "rel" $s.prod.releaseMarker) | quote }}
- name: RELEASE_PREFIX
  value: {{ include "site.p" (dict "root" $r "rel" $s.prod.releasePrefix) | quote }}
{{- end }}
- name: SITE_URL
  value: {{ printf "https://%s" (ternary (include "site.canonicalHostname" $r) (include "module.hostname" $r) $prod) | quote }}
- name: NOINDEX
  value: {{ ternary "off" "on" $prod | quote }}
- name: SITE_TITLE
  value: {{ $s.title | default $r.Values.tenant.displayName | default (include "module.slug" $r) | quote }}
{{- if $s.brand.bucket }}
- name: BRAND_BUCKET
  value: {{ $s.brand.bucket | quote }}
- name: BRAND_OBJECT
  value: {{ $s.brand.object | quote }}
{{- end }}
- name: FORCE_BUILD
  value: {{ $s.forceBuild | quote }}
- name: NODE_OPTIONS
  value: {{ $r.Values.builder.nodeOptions | quote }}
- name: SITE_PUBLISH_MARKER
  value: {{ include "site.publishMarker" (dict "root" $r "target" .target) | quote }}
- name: SITE_BUILD_LOCK_SECONDS
  value: {{ $r.Values.builder.activeDeadlineSeconds | quote }}
- name: SITE_SOURCE_MAX_OBJECTS
  value: {{ $r.Values.builder.sourceMaxObjects | int64 | quote }}
- name: SITE_SOURCE_MAX_OBJECT_BYTES
  value: {{ $r.Values.builder.sourceMaxObjectBytes | int64 | quote }}
- name: SITE_SOURCE_MAX_TOTAL_BYTES
  value: {{ $r.Values.builder.sourceMaxTotalBytes | int64 | quote }}
{{- end -}}

{{/* Object content CI writes last. Dev: <sourcePrefix>/.published. Prod: release.published beside release.json. */}}
{{- define "site.publishMarker" -}}
{{- if eq .target "prod" -}}
{{- include "site.p" (dict "root" .root "rel" "release.published") -}}
{{- else -}}
{{- printf "%s/.published" (trimSuffix "/" (include "site.p" (dict "root" .root "rel" .root.Values.site.dev.sourcePrefix))) -}}
{{- end -}}
{{- end -}}

{{/* Integer with a fallback. Sprig default treats 0 as empty, and 0 is a real watch/debounce value. */}}
{{- define "site.intOr" -}}
{{- if kindIs "invalid" .value -}}
{{- .fallback | int -}}
{{- else -}}
{{- .value | int -}}
{{- end -}}
{{- end -}}

{{- define "site.buildWatchSeconds" -}}
{{- $n := include "site.intOr" (dict "value" .Values.site.build.watchSeconds "fallback" 30) | int -}}
{{- if or (lt $n 0) (gt $n 3600) -}}
{{- fail (printf "site.build.watchSeconds must be an integer from 0 to 3600, got %v" .Values.site.build.watchSeconds) -}}
{{- end -}}
{{- $n -}}
{{- end -}}

{{- define "site.buildDebounceSeconds" -}}
{{- $n := include "site.intOr" (dict "value" .Values.site.build.debounceSeconds "fallback" 10) | int -}}
{{- if or (lt $n 0) (gt $n 600) -}}
{{- fail (printf "site.build.debounceSeconds must be an integer from 0 to 600, got %v" .Values.site.build.debounceSeconds) -}}
{{- end -}}
{{- $n -}}
{{- end -}}

{{- define "site.buildFullCheckSeconds" -}}
{{- $n := include "site.intOr" (dict "value" .Values.site.build.fullCheckSeconds "fallback" 900) | int -}}
{{- if or (lt $n 60) (gt $n 86400) -}}
{{- fail (printf "site.build.fullCheckSeconds must be an integer from 60 to 86400, got %v" .Values.site.build.fullCheckSeconds) -}}
{{- end -}}
{{- $n -}}
{{- end -}}

{{/* Site pod. Usage: include "site.pod" (dict "root" . "target" "dev"|"prod") */}}
{{- define "site.pod" -}}
{{- $r := .root }}
{{- $prod := eq .target "prod" }}
{{- $gated := and (not $prod) $r.Values.sso.enabled }}
{{- $full := include "module.fullname" $r }}
{{- $ng := $r.Values.nginx }}
{{- $op := $r.Values.oauth2Proxy }}
metadata:
  labels:
    {{- include "module.labels" $r | nindent 4 }}
    {{- with include "module.identityPodLabels" $r }}{{ . | nindent 4 }}{{- end }}
    axle.dev/component: {{ include "site.component" .target }}
    {{- if and (not $prod) (include "site.agentReachable" $r) }}
    # Spoke gateway-egress admits the gateway pod (agent browser) to pods with this label (WR16).
    axle.dev/agent-reachable: "true"
    {{- end }}
spec:
  serviceAccountName: {{ include "module.serviceAccountName" $r }}
  automountServiceAccountToken: false
  terminationGracePeriodSeconds: 30
  securityContext:
    runAsNonRoot: true
    runAsUser: 1000
    runAsGroup: 1000
    fsGroup: 1000
    fsGroupChangePolicy: OnRootMismatch
    seccompProfile:
      type: RuntimeDefault
  {{- include "module.scheduling" $r | nindent 2 }}
  initContainers:
    - name: sync-init
      image: {{ $r.Values.tools.image | quote }}
      imagePullPolicy: IfNotPresent
      command: [/bin/bash, /scripts/sync.sh, once]
      securityContext:
        {{- include "module.containerSecurityContext" (dict "readOnly" true) | nindent 8 }}
      env:
        - name: HOME
          value: /tmp
        {{- include "site.syncEnv" (dict "root" $r "target" .target) | nindent 8 }}
      resources:
        {{- toYaml $r.Values.tools.resources | nindent 8 }}
      volumeMounts:
        - name: scripts
          mountPath: /scripts
          readOnly: true
        - name: site
          mountPath: /site
        - name: tmp
          mountPath: /tmp
  containers:
    - name: nginx
      image: {{ $ng.image | quote }}
      imagePullPolicy: IfNotPresent
      securityContext:
        allowPrivilegeEscalation: false
        readOnlyRootFilesystem: true
        runAsNonRoot: true
        runAsUser: {{ $ng.runAsUser }}
        runAsGroup: {{ $ng.runAsUser }}
        privileged: false
        capabilities:
          drop: [ALL]
        seccompProfile:
          type: RuntimeDefault
      ports:
        - name: http
          containerPort: {{ $ng.port }}
          protocol: TCP
      readinessProbe:
        httpGet:
          path: /healthz
          port: http
        periodSeconds: 10
        timeoutSeconds: 3
      livenessProbe:
        httpGet:
          path: /healthz
          port: http
        periodSeconds: 30
        timeoutSeconds: 5
      resources:
        {{- toYaml $ng.resources | nindent 8 }}
      volumeMounts:
        - name: nginx-conf
          mountPath: /etc/nginx/conf.d/default.conf
          subPath: {{ ternary "prod.conf" "dev.conf" $prod }}
          readOnly: true
        - name: site
          mountPath: /site
          readOnly: true
        - name: nginx-tmp
          mountPath: /tmp
    - name: refresh
      image: {{ $r.Values.tools.image | quote }}
      imagePullPolicy: IfNotPresent
      command: [/bin/bash, /scripts/sync.sh, loop]
      securityContext:
        {{- include "module.containerSecurityContext" (dict "readOnly" true) | nindent 8 }}
      env:
        - name: HOME
          value: /tmp
        {{- include "site.syncEnv" (dict "root" $r "target" .target) | nindent 8 }}
      resources:
        {{- toYaml $r.Values.tools.resources | nindent 8 }}
      volumeMounts:
        - name: scripts
          mountPath: /scripts
          readOnly: true
        - name: site
          mountPath: /site
        - name: tmp
          mountPath: /tmp
    {{- if $gated }}
    - name: oauth2-proxy
      image: {{ $op.image | quote }}
      imagePullPolicy: IfNotPresent
      args:
        - --config=/etc/oauth2-proxy/oauth2-proxy.cfg
      securityContext:
        allowPrivilegeEscalation: false
        readOnlyRootFilesystem: true
        runAsNonRoot: true
        runAsUser: {{ $op.runAsUser }}
        runAsGroup: {{ $op.runAsUser }}
        privileged: false
        capabilities:
          drop: [ALL]
        seccompProfile:
          type: RuntimeDefault
      ports:
        - name: proxy
          containerPort: {{ $op.port }}
          protocol: TCP
      env:
        - name: OAUTH2_PROXY_CLIENT_SECRET
          valueFrom:
            secretKeyRef:
              name: {{ $full }}-oidc
              key: clientSecret
        - name: OAUTH2_PROXY_COOKIE_SECRET
          valueFrom:
            secretKeyRef:
              name: {{ $full }}-secrets
              key: {{ $op.cookieSecretKey }}
      readinessProbe:
        httpGet:
          path: /ping
          port: proxy
        periodSeconds: 10
        timeoutSeconds: 3
      livenessProbe:
        httpGet:
          path: /ping
          port: proxy
        periodSeconds: 30
      resources:
        {{- toYaml $op.resources | nindent 8 }}
      volumeMounts:
        - name: oauth2-proxy-config
          mountPath: /etc/oauth2-proxy
          readOnly: true
    {{- end }}
  volumes:
    - name: scripts
      configMap:
        name: {{ $full }}-hooks
        defaultMode: 0555
    - name: nginx-conf
      configMap:
        name: {{ $full }}-nginx
    - name: site
      emptyDir:
        sizeLimit: 1Gi
    - name: tmp
      emptyDir:
        sizeLimit: 64Mi
    - name: nginx-tmp
      emptyDir:
        sizeLimit: 64Mi
    {{- if $gated }}
    - name: oauth2-proxy-config
      configMap:
        name: {{ $full }}-oauth2-proxy
    {{- end }}
{{- end -}}

{{/* Builder pod. Usage: include "site.buildPod" (dict "root" . "target" "dev"|"prod") */}}
{{- define "site.buildPod" -}}
{{- $r := .root }}
{{- $watch := and (kindIs "bool" .watch) .watch }}
{{- include "module.requireDigest" (dict "name" "builder.image" "image" $r.Values.builder.image) }}
metadata:
  labels:
    {{- include "module.labels" $r | nindent 4 }}
    {{- with include "module.identityPodLabels" $r }}{{ . | nindent 4 }}{{- end }}
    axle.dev/component: site-build
    axle.dev/site-target: {{ .target }}
spec:
  restartPolicy: {{ ternary "Always" "Never" $watch }}
  {{- if $watch }}
  terminationGracePeriodSeconds: 30
  {{- end }}
  serviceAccountName: {{ include "module.serviceAccountName" $r }}
  automountServiceAccountToken: false
  securityContext:
    {{- include "module.podSecurityContext" $r | nindent 4 }}
  {{- include "module.scheduling" $r | nindent 2 }}
  containers:
    - name: build
      image: {{ $r.Values.builder.image | quote }}
      imagePullPolicy: IfNotPresent
      securityContext:
        {{- include "module.containerSecurityContext" (dict "readOnly" true) | nindent 8 }}
      env:
        {{- include "site.buildEnv" (dict "root" $r "target" .target) | nindent 8 }}
        {{- if $watch }}
        - name: SITE_WATCH_SECONDS
          value: {{ include "site.buildWatchSeconds" $r | quote }}
        - name: SITE_DEBOUNCE_SECONDS
          value: {{ include "site.buildDebounceSeconds" $r | quote }}
        - name: SITE_FULL_CHECK_SECONDS
          value: {{ include "site.buildFullCheckSeconds" $r | quote }}
        {{- end }}
      resources:
        {{- toYaml (ternary ($r.Values.builder.watchResources | default $r.Values.builder.resources) $r.Values.builder.resources $watch) | nindent 8 }}
      volumeMounts:
        - name: work
          mountPath: /work
        - name: tmp
          mountPath: /tmp
  volumes:
    - name: work
      emptyDir:
        sizeLimit: 2Gi
    - name: tmp
      emptyDir:
        sizeLimit: 256Mi
{{- end -}}

{{/* HTTPRoute + HealthCheckPolicy for a site Service. Usage: include "site.route" (dict "root" . "name" "site-dev" "hostnames" (list ...) "port" 4180 "healthPath" "/ping" ["healthWave" "-1"])
     The route stays at wave 5. healthWave (default 5) is only the HealthCheckPolicy: site-dev sets it before the
     Deployment so the NEG health check follows the Service port. Leaving the route at 5 keeps a first install from
     attaching that NEG before the pod can pass its own probes. */}}
{{- define "site.route" -}}
{{- $r := .root }}
{{- $healthWave := .healthWave | default "5" }}
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: {{ .name }}
  namespace: {{ include "module.namespace" $r }}
  labels:
    {{- include "module.labels" $r | nindent 4 }}
    axle.dev/component: {{ .name }}
  annotations:
    {{- include "module.wave" "5" | nindent 4 }}
spec:
  parentRefs:
    - group: gateway.networking.k8s.io
      kind: Gateway
      name: {{ $r.Values.edge.gateway.name }}
      namespace: {{ $r.Values.edge.gateway.namespace }}
      {{- with include "axle.edge.sectionName" (dict "root" $r "sectionName" $r.Values.edge.gateway.sectionName "namespace" (include "module.namespace" $r) "gatewayNamespace" $r.Values.edge.gateway.namespace) }}
      sectionName: {{ . }}
      {{- end }}
  hostnames:
    {{- range .hostnames }}
    - {{ . | quote }}
    {{- end }}
  rules:
    - matches:
        - path:
            type: PathPrefix
            value: /
      backendRefs:
        - group: ""
          kind: Service
          name: {{ .name }}
          port: {{ .port }}
          weight: 1
{{- with include "axle.edge.healthCheckPolicy" (dict "root" $r "name" .name "namespace" (include "module.namespace" $r) "service" .name
  "port" .port "path" .healthPath
  "labels" (printf "%s\naxle.dev/component: %s" (include "module.labels" $r) .name) "annotations" (include "module.wave" $healthWave)
  "checkIntervalSec" 15 "timeoutSec" 5 "healthyThreshold" 1 "unhealthyThreshold" 3) }}
---
{{ . }}
{{- end }}
{{- end -}}

{{/* Egress to the metadata server and Google APIs (site sync, builds). */}}
{{- define "site.googleEgress" -}}
{{- $n := .Values.network }}
{{- /* Google APIs on gcp, network.azureApis (Entra + Blob endpoint CIDRs) on azure (plan unit A3). */}}
{{- $cloudApis := ternary $n.azureApis $n.googleApis (eq (include "module.cloudProvider" .) "azure") }}
{{- if ne (include "module.cloudProvider" .) "azure" }}
- to:
    - ipBlock:
        cidr: {{ $n.metadataServer.cidr }}
  ports:
    {{- range $n.metadataServer.ports }}
    - port: {{ . }}
      protocol: TCP
    {{- end }}
{{- end }}
{{- if $cloudApis.cidrs }}
- to:
    {{- range $cloudApis.cidrs }}
    - ipBlock:
        cidr: {{ . }}
    {{- end }}
  ports:
    {{- range $cloudApis.ports }}
    - port: {{ . }}
      protocol: TCP
    {{- end }}
{{- end }}
{{- end -}}

{{/* Enabled targets in render order. */}}
{{- define "site.targets" -}}
{{- $t := list }}
{{- if .Values.site.dev.enabled }}{{ $t = append $t "dev" }}{{ end }}
{{- if .Values.site.prod.enabled }}{{ $t = append $t "prod" }}{{ end }}
{{- toJson $t -}}
{{- end -}}

{{/* Edge 301 from the non-canonical prod hostnames to the canonical host (plan 3.8.1): one RequestRedirect rule,
     path and query preserved, no backend (nothing reaches nginx). Rendered only while there is something to redirect. */}}
{{- define "site.redirectRoute" -}}
{{- $r := . }}
{{- $hosts := include "site.prodRedirectHostnames" $r | fromJsonArray }}
{{- if $hosts }}
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: site-prod-redirect
  namespace: {{ include "module.namespace" $r }}
  labels:
    {{- include "module.labels" $r | nindent 4 }}
    axle.dev/component: site-prod
  annotations:
    {{- include "module.wave" "5" | nindent 4 }}
spec:
  parentRefs:
    - group: gateway.networking.k8s.io
      kind: Gateway
      name: {{ $r.Values.edge.gateway.name }}
      namespace: {{ $r.Values.edge.gateway.namespace }}
      {{- with include "axle.edge.sectionName" (dict "root" $r "sectionName" $r.Values.edge.gateway.sectionName "namespace" (include "module.namespace" $r) "gatewayNamespace" $r.Values.edge.gateway.namespace) }}
      sectionName: {{ . }}
      {{- end }}
  hostnames:
    {{- range $hosts }}
    - {{ . | quote }}
    {{- end }}
  rules:
    - matches:
        - path:
            type: PathPrefix
            value: /
      filters:
        - type: RequestRedirect
          requestRedirect:
            scheme: https
            hostname: {{ include "site.canonicalHostname" $r | quote }}
            statusCode: 301
{{- end }}
{{- end -}}

{{/* Exact retired paths get HTTP 301 at the edge. Astro's static fallback pages answer 200. */}}
{{- define "site.pathRedirectRoute" -}}
{{- $r := . -}}
{{- $paths := .Values.site.prod.pathRedirects | default list -}}
{{- if $paths }}
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: site-prod-path-redirects
  namespace: {{ include "module.namespace" $r }}
  labels:
    {{- include "module.labels" $r | nindent 4 }}
    axle.dev/component: site-prod
  annotations:
    {{- include "module.wave" "5" | nindent 4 }}
spec:
  parentRefs:
    - group: gateway.networking.k8s.io
      kind: Gateway
      name: {{ $r.Values.edge.gateway.name }}
      namespace: {{ $r.Values.edge.gateway.namespace }}
      {{- with include "axle.edge.sectionName" (dict "root" $r "sectionName" $r.Values.edge.gateway.sectionName "namespace" (include "module.namespace" $r) "gatewayNamespace" $r.Values.edge.gateway.namespace) }}
      sectionName: {{ . }}
      {{- end }}
  hostnames:
    {{- range concat (include "site.prodServeHostnames" $r | fromJsonArray) (include "site.prodRedirectHostnames" $r | fromJsonArray) | uniq }}
    - {{ . | quote }}
    {{- end }}
  rules:
    {{- range $paths }}
    {{- if not (and (kindIs "map" .) (kindIs "string" .from) (kindIs "string" .to) (regexMatch "^/[A-Za-z0-9/_~.-]*$" .from) (regexMatch "^/[A-Za-z0-9/_~.-]*$" .to) (ne .from .to) (ne .from "/")) }}
    {{- fail "site.prod.pathRedirects entries require distinct same-site from/to absolute paths (from cannot be /)" }}
    {{- end }}
    - matches:
        - path:
            type: Exact
            value: {{ .from | quote }}
      filters:
        - type: RequestRedirect
          requestRedirect:
            scheme: https
            hostname: {{ include "site.canonicalHostname" $r | quote }}
            path:
              type: ReplaceFullPath
              replaceFullPath: {{ .to | quote }}
            statusCode: 301
    {{- end }}
{{- end }}
{{- end -}}

{{/*
Prod Content-Security-Policy: the platform baseline plus per-tenant extra sources (site.prod.csp.extraSources,
directive -> [https origins]) for embeds the site uses (e.g. a form endpoint, a booking widget). Only the listed
directives may be widened; sources must be https:// origins without quotes, spaces or semicolons.
*/}}
{{- define "site.prodCsp" -}}
{{- $base := dict "default-src" (list "'self'") "base-uri" (list "'self'") "object-src" (list "'none'") "frame-ancestors" (list "'none'") "form-action" (list "'self'") "img-src" (list "'self'" "data:" "https:") "font-src" (list "'self'" "data:") "style-src" (list "'self'" "'unsafe-inline'") "script-src" (list "'self'" "'unsafe-inline'") "connect-src" (list "'self'") "frame-src" (list "'self'") -}}
{{- $order := list "default-src" "base-uri" "object-src" "frame-ancestors" "form-action" "img-src" "font-src" "style-src" "script-src" "connect-src" "frame-src" -}}
{{- $widenable := list "form-action" "img-src" "font-src" "style-src" "script-src" "connect-src" "frame-src" -}}
{{- $extra := ((.Values.site.prod.csp | default dict).extraSources | default dict) -}}
{{- range $d, $srcs := $extra -}}
{{- if not (has $d $widenable) -}}{{- fail (printf "site.prod.csp.extraSources: directive %s may not be widened (allowed: %s)" $d (join ", " $widenable)) -}}{{- end -}}
{{- range $srcs -}}
{{- if not (regexMatch "^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~/-]*)?$" .) -}}{{- fail (printf "site.prod.csp.extraSources.%s: %q is not an https origin" $d .) -}}{{- end -}}
{{- end -}}
{{- end -}}
{{- $parts := list -}}
{{- range $order -}}
{{- if or (ne . "frame-src") (hasKey $extra .) -}}
{{- $v := concat (get $base .) ((get $extra .) | default list) | uniq -}}
{{- $parts = append $parts (printf "%s %s" . (join " " $v)) -}}
{{- end -}}
{{- end -}}
{{- join "; " $parts -}}
{{- end -}}

{{/*
Dev preview (WR03): origins allowed to frame the dev site (Pulse) and to read /.manifest.json with credentials.
Each entry must be an https:// origin without path, quotes, spaces or wildcards. Returns a JSON list.
Usage: include "site.previewOrigins" (dict "root" . "key" "frameAncestors"|"probeOrigins")
*/}}
{{- define "site.previewOrigins" -}}
{{- $l := index ((.root.Values.site.preview | default dict)) .key | default list -}}
{{- range $l -}}
{{- if not (and (kindIs "string" .) (regexMatch "^https://[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)*(:[0-9]{1,5})?$" .)) -}}
{{- fail (printf "site.preview.%s: %v is not an https:// origin without path (no wildcards)" $.key .) -}}
{{- end -}}
{{- end -}}
{{- toJson ($l | uniq) -}}
{{- end -}}

{{/* Dev frame header: CSP frame-ancestors 'self' <origins> when site.preview.frameAncestors is set, else X-Frame-Options SAMEORIGIN. */}}
{{- define "site.devFrameHeader" -}}
{{- $fa := include "site.previewOrigins" (dict "root" . "key" "frameAncestors") | fromJsonArray -}}
{{- if $fa -}}
add_header Content-Security-Policy "frame-ancestors 'self' {{ join " " $fa }}" always;
{{- else -}}
add_header X-Frame-Options SAMEORIGIN always;
{{- end -}}
{{- end -}}

{{/* Dev nginx security headers. Nested add_header replaces the inherited set, so locations that set a header include this. */}}
{{- define "site.nginxDevHeaders" -}}
add_header X-Content-Type-Options nosniff always;
add_header Referrer-Policy strict-origin-when-cross-origin always;
{{ include "site.devFrameHeader" . }}
add_header X-Robots-Tag "noindex, nofollow" always;
{{- end -}}

{{/* Prod nginx security headers. Nested add_header replaces the inherited set, so locations that set a header include this. */}}
{{- define "site.nginxProdHeaders" -}}
{{- $hsts := .Values.site.prod.hsts -}}
add_header X-Content-Type-Options nosniff always;
add_header Referrer-Policy strict-origin-when-cross-origin always;
add_header X-Frame-Options DENY always;
{{- if $hsts.enabled }}
add_header Strict-Transport-Security "max-age={{ $hsts.maxAge | int64 }}" always;
{{- end }}
add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;
add_header Content-Security-Policy "{{ include "site.prodCsp" . }}" always;
{{- end -}}

{{/* oauth2-proxy whitelist_domains (return redirect after sign-in, e.g. back to Pulse): exact hosts, optional port; wildcards refused. */}}
{{- define "site.whitelistDomains" -}}
{{- $l := .Values.oauth2Proxy.whitelistDomains | default list -}}
{{- range $l -}}
{{- if not (and (kindIs "string" .) (regexMatch "^[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)*(:[0-9]{1,5})?$" .)) -}}
{{- fail (printf "oauth2Proxy.whitelistDomains: %v must be an exact host (no scheme, path or wildcard)" .) -}}
{{- end -}}
{{- end -}}
{{- toJson ($l | uniq) -}}
{{- end -}}
