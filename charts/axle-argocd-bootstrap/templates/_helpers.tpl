{{- define "axle-argocd-bootstrap.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.Version | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
axle.dev/layer: core
{{- end -}}

{{/* Source repos every project may use: the fleet repo and the chart registry. */}}
{{- define "axle-argocd-bootstrap.baseSourceRepos" -}}
- {{ .Values.fleet.repoURL | quote }}
- {{ .Values.charts.registry | quote }}
{{- end -}}
