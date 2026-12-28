{{/*
Shared-edge helpers (plan unit A4). One copy per chart that puts routes on the shared Gateway; every
copy is byte-identical to charts/axle-spoke/templates/_edge.tpl (each chart's tests/test_static.sh).

Flavours: gke = GKE Gateway (gcp); agc = Application Gateway for Containers (azure default);
ngf = NGINX Gateway Fabric (azure, the `small` sizing profile).
*/}}

{{/* edge.flavor when set, else gke on cloud.provider gcp and agc on azure. gke runs on gcp only, agc and ngf on azure only. */}}
{{- define "axle.edge.flavor" -}}
{{- $v := .Values -}}
{{- $p := ($v.cloud | default dict).provider | default ($v.secrets | default dict).provider | default "gcp" -}}
{{- $f := ($v.edge | default dict).flavor | default (ternary "agc" "gke" (eq $p "azure")) -}}
{{- if not (has $f (list "gke" "agc" "ngf")) }}{{ fail (printf "edge.flavor must be gke, agc or ngf, got %q" $f) }}{{ end -}}
{{- if ne (eq $f "gke") (eq $p "gcp") }}{{ fail (printf "edge.flavor %s does not run on cloud.provider %s (gke on gcp; agc or ngf on azure)" $f $p) }}{{ end -}}
{{- $f -}}
{{- end -}}

{{/* parentRef sectionName. gke: the configured name (the Gateway has a single https listener). agc/ngf: the Gateway
     has one https listener per hostname, so a route names none and binds every listener its hostnames match;
     a route in the Gateway's own namespace keeps the configured name (on agc/ngf the *.<apex> listener) because
     the :80 listener admits that namespace for the https redirect and the ACME HTTP-01 challenges.
     Usage: include "axle.edge.sectionName" (dict "root" $ "sectionName" <name> "namespace" <route namespace> "gatewayNamespace" <ns>) */}}
{{- define "axle.edge.sectionName" -}}
{{- if or (eq (include "axle.edge.flavor" .root) "gke") (eq (toString .namespace) (toString .gatewayNamespace)) -}}
{{- .sectionName -}}
{{- end -}}
{{- end -}}

{{/* Load-balancer health check for one Service, or nothing. gke: networking.gke.io HealthCheckPolicy; agc:
     alb.networking.azure.io/v1 HealthCheckPolicy (probes from the AGC subnet, 2xx healthy); ngf: none (NGINX marks
     upstreams down passively and only Ready endpoints are upstreams). `port` is the container port the probe hits;
     `path` is emitted as given (quote it at the call site when the old template did).
     Usage: include "axle.edge.healthCheckPolicy" (dict "root" $ "name" <name> "namespace" <ns> "service" <Service>
       "port" <port> "path" <path> "labels" <yaml> ["annotations" <yaml>] ["apiVersion" <gke apiVersion>]
       ["checkIntervalSec" 15 "timeoutSec" 5 "healthyThreshold" 1 "unhealthyThreshold" 3]) */}}
{{- define "axle.edge.healthCheckPolicy" -}}
{{- $f := include "axle.edge.flavor" .root -}}
{{- $interval := .checkIntervalSec | default 15 -}}
{{- $timeout := .timeoutSec | default 5 -}}
{{- $healthy := .healthyThreshold | default 1 -}}
{{- $unhealthy := .unhealthyThreshold | default 3 -}}
{{- if ne $f "ngf" -}}
apiVersion: {{ ternary (.apiVersion | default "networking.gke.io/v1") "alb.networking.azure.io/v1" (eq $f "gke") }}
kind: HealthCheckPolicy
metadata:
  name: {{ .name }}
  namespace: {{ .namespace }}
  labels:
    {{- .labels | nindent 4 }}
  {{- with .annotations }}
  annotations:
    {{- . | nindent 4 }}
  {{- end }}
spec:
{{- if eq $f "gke" }}
  default:
    checkIntervalSec: {{ $interval }}
    timeoutSec: {{ $timeout }}
    healthyThreshold: {{ $healthy }}
    unhealthyThreshold: {{ $unhealthy }}
    config:
      type: HTTP
      httpHealthCheck:
        port: {{ .port }}
        requestPath: {{ .path }}
  targetRef:
    group: ""
    kind: Service
    name: {{ .service }}
{{- else }}
  targetRef:
    group: ""
    kind: Service
    name: {{ .service }}
    namespace: {{ .namespace }}
  default:
    interval: {{ printf "%vs" $interval }}
    timeout: {{ printf "%vs" $timeout }}
    healthyThreshold: {{ $healthy }}
    unhealthyThreshold: {{ $unhealthy }}
    port: {{ .port }}
    useTLS: false
    http:
      path: {{ .path }}
      match:
        statusCodes:
          - start: 200
            end: 299
{{- end }}
{{- end -}}
{{- end -}}

{{/* Backend timeout for one routed Service (long uploads, streamed responses, WebSockets). gke: GCPBackendPolicy on
     the Service (timeoutSec plus connection draining); agc: RoutePolicy routeTimeout on the HTTPRoute; ngf:
     ProxySettingsPolicy read/send timeouts on the HTTPRoute (connection draining has no equivalent on either).
     Usage: include "axle.edge.backendPolicy" (dict "root" $ "name" <name> "namespace" <ns> "service" <Service>
       "route" <HTTPRoute> "timeoutSec" <n> "drainingTimeoutSec" <n> "labels" <yaml> ["annotations" <yaml>]) */}}
{{- define "axle.edge.backendPolicy" -}}
{{- $f := include "axle.edge.flavor" .root -}}
{{- $t := int .timeoutSec -}}
apiVersion: {{ get (dict "gke" "networking.gke.io/v1" "agc" "alb.networking.azure.io/v1" "ngf" "gateway.nginx.org/v1alpha1") $f }}
kind: {{ get (dict "gke" "GCPBackendPolicy" "agc" "RoutePolicy" "ngf" "ProxySettingsPolicy") $f }}
metadata:
  name: {{ .name }}
  namespace: {{ .namespace }}
  labels:
    {{- .labels | nindent 4 }}
  {{- with .annotations }}
  annotations:
    {{- . | nindent 4 }}
  {{- end }}
spec:
{{- if eq $f "gke" }}
  default:
    timeoutSec: {{ .timeoutSec }}
    connectionDraining:
      drainingTimeoutSec: {{ .drainingTimeoutSec }}
  targetRef:
    group: ""
    kind: Service
    name: {{ .service }}
{{- else if eq $f "agc" }}
  targetRef:
    group: gateway.networking.k8s.io
    kind: HTTPRoute
    name: {{ .route }}
    namespace: {{ .namespace }}
  default:
    timeouts:
      routeTimeout: {{ printf "%ds" $t }}
{{- else }}
  targetRefs:
    - group: gateway.networking.k8s.io
      kind: HTTPRoute
      name: {{ .route }}
  timeout:
    {{- /* NGINX durations take at most four digits. */}}
    {{- $d := ternary (printf "%ds" $t) (printf "%dm" (div (add $t 59) 60)) (le $t 9999) }}
    read: {{ $d }}
    send: {{ $d }}
{{- end }}
{{- end -}}
