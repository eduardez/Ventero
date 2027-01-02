# File: deploy/helm/ventero/templates/_helpers.tpl
# Purpose: Shared name/label/namespace helpers for ventero templates.
# Backlinks: all templates in deploy/helm/ventero/templates/
# Last: 2027-01-02
{{- define "ventero.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "ventero.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name (include "ventero.name" .) | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}

{{- define "ventero.namespace" -}}
{{- default "ventero" .Values.namespace.name }}
{{- end }}

{{- define "ventero.labels" -}}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version | replace "+" "_" }}
app.kubernetes.io/name: {{ include "ventero.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "ventero.selectorLabels" -}}
app.kubernetes.io/name: {{ include "ventero.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "ventero.databaseEnv" -}}
- name: POSTGRES_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ .Values.postgres.existingSecret }}
      key: {{ .Values.postgres.passwordKey }}
- name: DATABASE_URL
  value: "postgresql://{{ .Values.postgres.username }}:$(POSTGRES_PASSWORD)@{{ .Values.postgres.host }}:{{ .Values.postgres.port }}/{{ .Values.postgres.database }}"
{{- end }}

{{- define "ventero.artifactsClaim" -}}
{{- default (printf "%s-artifacts" (include "ventero.fullname" .)) .Values.artifacts.existingClaim }}
{{- end }}

{{- define "ventero.nodesTlsSecret" -}}
{{- default (printf "%s-tls" (include "ventero.fullname" .)) .Values.nodes.tlsSecretName }}
{{- end }}
