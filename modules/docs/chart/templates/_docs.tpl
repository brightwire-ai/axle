{{/* Private nginx security headers. Nested add_header replaces the inherited set, so locations that set a header include this. */}}
{{- define "docs.nginxPrivateHeaders" -}}
add_header X-Content-Type-Options nosniff always;
add_header Referrer-Policy strict-origin-when-cross-origin always;
add_header X-Frame-Options SAMEORIGIN always;
{{- end -}}

{{/* Public nginx security headers. Nested add_header replaces the inherited set, so locations that set a header include this. */}}
{{- define "docs.nginxPublicHeaders" -}}
add_header X-Content-Type-Options nosniff always;
add_header Referrer-Policy strict-origin-when-cross-origin always;
add_header X-Frame-Options DENY always;
add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;
add_header Content-Security-Policy "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; img-src 'self' data:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'" always;
{{- end -}}

{{/*
Site pod template shared by the private (docs) and public (docs-public) Deployments.
Usage: include "docs.sitePod" (dict "root" . "variant" "private"|"public" "component" "docs")
  init  sync   module-tools sync.sh (once): waits for <prefix>.manifest.json, downloads the tree
  nginx        read-only nginx-unprivileged serving /site/current
  refresh      module-tools sync.sh (loop): re-syncs when the manifest generation changes
  oauth2-proxy (private only) the only path from the edge to nginx
*/}}
{{- define "docs.sitePod" -}}
{{- $r := .root }}
{{- $pub := eq .variant "public" }}
{{- $full := include "module.fullname" $r }}
{{- $prefix := ternary $r.Values.public.sitePrefix $r.Values.docs.sitePrefix $pub }}
{{- $ng := $r.Values.nginx }}
{{- $op := $r.Values.oauth2Proxy }}
metadata:
  labels:
    {{- include "module.labels" $r | nindent 4 }}
    {{- with include "module.identityPodLabels" $r }}{{ . | nindent 4 }}{{- end }}
    axle.dev/component: {{ .component }}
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
        {{- include "docs.syncEnv" (dict "root" $r "prefix" $prefix) | nindent 8 }}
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
          subPath: {{ ternary "public.conf" "private.conf" $pub }}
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
        {{- include "docs.syncEnv" (dict "root" $r "prefix" $prefix) | nindent 8 }}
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
    {{- if and (not $pub) $r.Values.sso.enabled }}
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
    {{- if and (not $pub) $r.Values.sso.enabled }}
    - name: oauth2-proxy-config
      configMap:
        name: {{ $full }}-oauth2-proxy
    {{- end }}
{{- end -}}

{{/*
Builder pod template (docs-builder image). Usage: include "docs.buildPod" (dict "root" . "variant" "private"|"public")
*/}}
{{- define "docs.buildPod" -}}
{{- $r := .root }}
{{- include "module.requireDigest" (dict "name" "builder.image" "image" $r.Values.builder.image) }}
metadata:
  labels:
    {{- include "module.labels" $r | nindent 4 }}
    {{- with include "module.identityPodLabels" $r }}{{ . | nindent 4 }}{{- end }}
    axle.dev/component: docs-build
spec:
  restartPolicy: Never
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
        {{- include "docs.buildEnv" (dict "root" $r "variant" .variant) | nindent 8 }}
      resources:
        {{- toYaml $r.Values.builder.resources | nindent 8 }}
      volumeMounts:
        - name: work
          mountPath: /work
        - name: cache
          mountPath: /app/site/node_modules/.cache
        - name: tmp
          mountPath: /tmp
  volumes:
    - name: work
      emptyDir:
        sizeLimit: 2Gi
    - name: cache
      emptyDir:
        sizeLimit: 1Gi
    - name: tmp
      emptyDir:
        sizeLimit: 256Mi
{{- end -}}

{{/* HTTPRoute + HealthCheckPolicy for a site Service. Usage: include "docs.route" (dict "root" . "name" "docs" "hostname" ... "port" 4180 "healthPath" "/ping") */}}
{{- define "docs.route" -}}
{{- $r := .root }}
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
    - {{ .hostname | quote }}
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
  "labels" (printf "%s\naxle.dev/component: %s" (include "module.labels" $r) .name) "annotations" (include "module.wave" "5")
  "checkIntervalSec" 15 "timeoutSec" 5 "healthyThreshold" 1 "unhealthyThreshold" 3) }}
---
{{ . }}
{{- end }}
{{- end -}}

{{/* DNS egress for site sync and builds: cluster kube-dns plus optional NodeLocal resolvers. */}}
{{- define "docs.dnsEgress" -}}
{{- $n := .Values.network }}
- to:
    - namespaceSelector:
        matchLabels:
          kubernetes.io/metadata.name: kube-system
      podSelector:
        matchLabels:
          k8s-app: kube-dns
    {{- range $n.dnsResolverIps }}
    - ipBlock:
        cidr: {{ . }}/32
    {{- end }}
  ports:
    - port: 53
      protocol: UDP
    - port: 53
      protocol: TCP
{{- end -}}

{{/* Egress to the metadata server and Google APIs (site sync, builds). */}}
{{- define "docs.googleEgress" -}}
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
