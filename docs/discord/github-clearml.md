# GitHub App, ClearML y recuperación de PR runs

Documento operativo del anexo 01. Complementa `PDR.md`, `comandos.md` y
`operacion.md`.

## Configuración

Variables de entorno (`env`) — secretos por referencia, nunca en Git:

| Variable | Uso |
|---|---|
| `GITHUB_APP_ID` | ID de la GitHub App. |
| `GITHUB_APP_PRIVATE_KEY_PATH` | Ruta a la clave privada PEM (fs 600). |
| `GITHUB_APP_INSTALLATION_ID` | Instalación esperada; el manifiesto puede fijar otra por proyecto. |
| `GITHUB_API_HOST` | Opcional; por defecto `https://api.github.com`. |
| `VENTERO_RUNS_DISPATCH_ENABLED` | `true` solo cuando el despacho real a ClearML está aprobado. |
| `GITHUB_WEBHOOK_SECRET` | Opcional; reservado para deduplicación de webhooks. |

La configuración versionada vive en `config_revisions`:

- `runs.projects`: `{ projects: [{ id, guildId, channelId, project, repo,
  repositoryId, githubInstallationId, approvedProfile,
  approvedProfileVersion, budgetMinutes, executionMode, allowedRoles,
  maxActiveRuns }] }`.
- `runs.profiles`: `{ profiles: [{ name, version, repositoryId,
  githubInstallationId, image, imageDigest, codeRevision, entrypoint, dataset,
  evaluationContract, resources, maxRuntimeMinutes, gpuClass, clearMlQueue,
  executionMode, baseline?, primaryMetric?, metricComparable?,
  discordLinkApproved? }] }`.

`imageDigest`, `codeRevision`, `resources`, `evaluationContract` y
`clearMlQueue` son obligatorios. Un perfil sin digest o sin contrato no admite
ejecución.

## Permisos de la GitHub App

- Instalación **solo en repositorios seleccionados** del proyecto; nunca
  `All repositories` en producción.
- Permisos mínimos: `Metadata: read`, `Pull requests: read and write`
  (crear/editar el comentario público del PR). No requiere `Administration`,
  `Contents: write`, `Actions`, `Checks` ni `Issues` de escritura.
- El comentario se localiza por marcador invisible
  `<!-- ventero-run:<uuid> -->` y solo se recupera si el autor es el bot.
- Antes de admitir y antes de despachar se reconsulta el PR (estado, draft,
  repositorio base con `repositoryId`, ausencia de fork, SHA de cabeza) y la
  membresía/rol en vivo del solicitante. Un cambio de SHA o una revocación de
  rol bloquea el run.

## Procedencia del artefacto aprobado

Un artefacto solo es válido si:

1. Existe en `run_artifacts` para el mismo `profile_name`/`profile_version`.
2. `provenance.build_commit_sha` coincide con el SHA de cabeza del PR.
3. `image_digest` coincide con el del perfil aprobado.
4. `approved_at` está fijado y `revoked_at` está vacío.

Un PR de un commit sin artefacto aprobado queda en `WAITING_REVIEW` con motivo
de revisión de build confiable; no se publica una referencia de PR no
verificada.

## Despacho a ClearML y reconciliación

La ejecución real usa `executionMode: "clearml"` tanto en el proyecto como en
el perfil. Las configuraciones antiguas `maritornes` requieren una nueva
revisión de ambos registros y de `clearMlQueue`; no se convierten en silencio.
`simulation` sigue siendo un modo DEV separado. Maritornes gestiona el proceso
ClearML Agent en el nodo, no un backend de Ventero. ClearML asigna el worker;
Ventero no reserva uno al encolar. Sin consumidores, una tarea puede seguir en
cola. Ni un inventario ni una tarea en cola prueban uso de GPU.

- Cada intento tiene un `attemptMarker` único. Antes de crear la tarea se
  persiste `run_dispatch_intents` (`CREATED`), tras crear la tarea
  (`TASK_CREATED`) y tras encolarla (`ENQUEUED`).
- Si la respuesta se pierde o el proceso cae, el intento queda en
  `AMBIGUOUS` y el run en `WAITING_REVIEW`. No se reintenta a ciegas: un
  operador debe comprobar el backend y liberar el intento.
- Un fallo de ClearML nunca marca el job como `QUEUED` ni el run como exitoso.
- `runLoopOnce` reconcilia runs abiertos, envejece intentos sin confirmar y
  drena la outbox de entregas. Se ejecuta desde `ventero.runs` (cron cada
  minuto) y desde la reconciliación.
- Métricas validadas: la reconciliación usa `readValidatedTaskMetrics`
  (`src/lib/server/clearml/metrics.ts`). Primero el endpoint de escalares;
  si no hay (404, común cuando el entrypoint no usa el SDK), fallback estricto
  al JSON `sandbox-smoke-v1` en `events.get_task_log`. Se validan las
  etiquetas de la tarea (`ventero_run/sha/repo/profile/marker`), la
  procedencia (`commit_sha`/`image_digest` concretos deben coincidir con el
  perfil aprobado; `unknown` se registra como no verificado) y los límites de
  cada métrica. Un rechazo no bloquea el estado del run; un fallo de transporte
  se distingue de la ausencia de evidencia.
- En modo simulación (`development`), cada intento usa el backend simulado y
  nunca contacta ClearML.

## Outbox y entregas

- Cada cambio relevante añade un `run_events` y una o varias filas
  `run_deliveries` (padre del hilo, hilo, comentario de PR).
- Anti-duplicados: `finalizeRun` es idempotente (lock + guardia terminal), así
  que un run produce exactamente un lote terminal de entregas. El drenaje
  renderiza cada entrega con el estado de su propio evento (no el estado final
  del run), suprime terminales repetidos y usa nonces cortos y distintos para
  que Discord deduplique a nivel de red; `seq >= 100` mantiene nonces <= 25
  caracteres. `tests/delivery-recovery.test.ts` cubre duplicados, backlog y
  truncado.
- Los envíos se serializan por destino y run. Los errores transitorios
  (429/5xx, red) se reintentan con backoff; los permanentes (403/401, falta de
  configuración) quedan `failed` y el run conserva la verdad del fallo.
- El comentario de PR se edita con `PATCH`; si se perdió el ID se recupera por
  marcador solo si pertenece al bot. Un 429 se respeta con backoff.
- Operador: `POST /api/v1/discord/runs/{id}/replay` (admin, MFA, same-origin)
  reencola solo entregas fallidas. No inicia compute ni inventa estados.

## Arranque y apagado

- El worker de runs es idempotente y seguro de reiniciar; los leases de
  entrega y los intentos sin confirmar impiden duplicar hilos o tareas.
- Un hilo archivado se desarchiva y se une (`unarchiveThread`, `joinThread`)
  antes de publicar; si falta el mensaje padre no se crea otro silenciosamente
  (entrega degradada visible).
- Rollback: desactivar `VENTERO_RUNS_DISPATCH_ENABLED` y el kill switch
  `discord.submissions`; los runs abiertos se reconcilian sin nuevos despachos.

## Integraciones: configuración operativa en PostgreSQL

- WebUI `Integrations` (admin, `config:read`/`config:write`) gestiona la
  configuración no secreta de Discord/GitHub/ClearML en `integration_config`
  (versionada por `version`, historial en `integration_config_revisions`,
  rollback = nueva versión que restaura una anterior). El entorno de arranque
  queda mínimo: PG, secretos de sesión/cifrado, OAuth/bot básico de Discord,
  seguridad y allowlist de admin.
- Secretos (ClearML `accessKey`/`secretKey`) en `integration_secrets`,
  envelope AES-256-GCM: DEK aleatoria envuelta con `VENTERO_MASTER_KEY`
  (32 bytes base64, solo env, nunca en PG ni en respuestas API). La API solo
  devuelve valores enmascarados (`••••1234`). Rotación:
  `VENTERO_MASTER_KEY_PREVIOUS` + `rotateMasterKey()` (re-envuelve DEKs).
- Migración idempotente al primer acceso: `runs.projects`, `runs.profiles`,
  `discord.projects`, `discord.submissions` (desde `config_revisions`) y
  `CLEARML_PROJECT`/`CLEARML_TRUSTED_QUEUE` (env) se importan una vez si la
  integración aún no tiene fila. Sin secretos ni eco de credenciales en logs.
- SSRF: toda URL configurable (p.ej. `baseUrl` de ClearML) exige http/https,
  sin credenciales embebidas, y todos los IPs resueltos deben ser públicos;
  se valida al guardar y en cada petición/redirect (`fetchGuarded`). Rangos
  privados/loopback/link-local solo se permiten con `APP_ENV=development` o
  `VENTERO_ALLOW_PRIVATE_INTEGRATION_HOSTS=true` (laboratorio/ADAM).
- Fallo cerrado por operación: una integración sin configurar no rompe el
  dashboard ni otras operaciones; solo la operación dependiente devuelve error
  claro con estado persistente en la pestaña Integrations.
