# File: deploy/helm/cervantes-compute/templates/_helpers.tpl
# Purpose: Shared name/label/namespace helpers for cervantes-compute templates.
# Backlinks: all templates in deploy/helm/cervantes-compute/templates/
# Last: 2027-01-02
{{- define "cervantes-compute.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "cervantes-compute.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name (include "cervantes-compute.name" .) | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}

{{- define "cervantes-compute.namespace" -}}
{{- default "ventero" .Values.namespace.name }}
{{- end }}

{{- define "cervantes-compute.labels" -}}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version | replace "+" "_" }}
app.kubernetes.io/name: {{ include "cervantes-compute.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "cervantes-compute.selectorLabels" -}}
app.kubernetes.io/name: {{ include "cervantes-compute.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "cervantes-compute.databaseEnv" -}}
- name: POSTGRES_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ .Values.postgres.existingSecret }}
      key: {{ .Values.postgres.passwordKey }}
- name: DATABASE_URL
  value: "postgresql://{{ .Values.postgres.username }}:$(POSTGRES_PASSWORD)@{{ .Values.postgres.host }}:{{ .Values.postgres.port }}/{{ .Values.postgres.database }}"
{{- end }}

{{- define "cervantes-compute.artifactsClaim" -}}
{{- default (printf "%s-artifacts" (include "cervantes-compute.fullname" .)) .Values.artifacts.existingClaim }}
{{- end }}

{{- define "cervantes-compute.nodesTlsSecret" -}}
{{- default (printf "%s-tls" (include "cervantes-compute.fullname" .)) .Values.nodes.tlsSecretName }}
{{- end }}
