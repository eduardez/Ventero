# File: deploy/helm/cervantes-compute/templates/_helpers.tpl
# Purpose: Shared name/label helpers for cervantes-compute templates.
# Backlinks: all templates in deploy/helm/cervantes-compute/templates/
# Last: 2025-12-30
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
