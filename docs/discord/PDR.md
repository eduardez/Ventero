# PDR — Integración Ventero × Discord (DEV)

Fecha: 2027-01-01. Estado: implementado para DEV; producción bloqueada hasta
ADR de piloto.

## Alcance

1. Login OAuth2 en guild DEV con rol resuelto y todos los entitlements
   mapeados conservados.
2. Lanzamiento simulado de admin desde la web/API; usuarios ordinarios
   (researcher, reviewer, outsider) no tienen ruta web/API de lanzamiento.
3. Interacción firmada de Discord (`/ventero`) que crea un job simulado visible
   en Ventero, con estado y cancelación, sin GPU real ni ClearML de producción.
4. Pruebas offline, documentación operativa en español y runbook.

## Decisiones clave

- `src/lib/schemas/domain.ts` es la única matriz de capacidades. Researcher
  solo conserva `jobs:read:own`; reviewer es solo lectura
  (`jobs:read:any`, `workers:read`, `queue:read`, `audit:read`).
- Las sumisiones de investigación entran exclusivamente por el servicio de
  interacciones firmadas (`src/lib/server/discord/interactions.ts`), nunca por
  la API web.
- Firma Ed25519 sobre `timestamp + raw body` verificada antes de parsear JSON;
  reloj permitido ±300 s.
- Deduplicación por `(application_id, interaction_id)` con respuesta cacheada.
- Interacciones, bot y registro de comandos son solo DEV; `APP_ENV=production`
  queda cerrado (`404` en interacciones, `403` en registro).
- Cancelación veraz: un job `RUNNING`/`STARTING`/`QUEUED` pasa a `CANCELLING`
  hasta que el ejecutor (bucle de simulación o worker) confirma.
- Botones de confirmación de un solo uso, ligados a actor, guild, canal,
  proyecto y versión, con TTL de 10 minutos.
- Kill switch de sumisiones en `config_revisions` (`discord.submissions`) más
  variable de entorno `DISCORD_SUBMISSIONS_ENABLED`.
- El modo simulación (`VENTERO_EXECUTION_MODE=simulation`) es obligatorio para
  confirmar y despachar; se rechaza en producción.

## No objetivos

- Ejecución real en GPU, contacto con ClearML de producción, envío de mensajes
  a Discord real o registro global de comandos.
- Producción multi-guild o comandos globales.

## Criterios de aceptación

Ver `docs/discord/pruebas.md` y `docs/discord/evidencias/`.

## Anexo 01 — Ejecución de PR desde Discord

### Experiencia

1. Un researcher ejecuta `/ventero run pr:<ref>` en el canal autorizado.
   `<ref>` acepta `12`, `#12`, `PR12`, `owner/repo#12` o la URL del PR.
2. Ventero resuelve el PR contra el repositorio del canal y la instalación
   aprobada de GitHub App. Nunca acepta un issue, un fork, otro repositorio ni
   un enlace ambiguo; responde con el ejemplo `/ventero run pr:12`.
3. La admisión es automática solo si pasan comprobaciones aprobadas:
   PR abierto y no borrador; repositorio base con `repositoryId` y
   `githubInstallationId` esperados; sin fork; perfil de ejecución aprobado y
   vigente; artefacto aprobado con procedencia que enlaza el SHA de cabeza
   exacto (`build_commit_sha` + `image_digest`); miembro de Discord y rol
   revalidados en vivo; cuota del proyecto. Cualquier fallo deja el run en
   `WAITING_REVIEW` con motivo y **no** crea job ni tarea ClearML.
4. Si todo pasa, se admite un único run activo por
   `(proyecto, repositorio, PR, SHA, perfil, modo)` y se despacha una tarea
   ClearML por intento (o la simulación explícita en DEV). Solo ClearML elige
   el agente que consume de la cola del perfil aprobado. Maritornes controla
   localmente el subproceso ClearML Agent, no reclama jobs de Ventero. Un duplicado
   devuelve el hilo existente; un resultado terminal se devuelve sin reejecutar
   salvo `/ventero rerun run:<id>` explícito.
5. El hilo de Discord y el comentario público en el PR se crean desde una
   outbox transaccional (`run_events` + `run_deliveries`). El comentario
   público no contiene IDs de Discord, secretos ni menciones crudas.

### Comandos nuevos

| Comando | Comportamiento |
|---|---|
| `/ventero run pr:<ref>` | Admite y despacha o bloquea con motivo; idempotente por clave activa. |
| `/ventero status run:<id>` | Estado real de admisión, ejecución y entrega; visible al solicitante, al staff del proyecto y en el hilo. |
| `/ventero cancel run:<id>` | Botón de confirmación (TTL 10 min). Registra la petición, pasa a `CANCELLING` y solo confirma `CANCELLED` con evidencia del ejecutor. |
| `/ventero rerun run:<id>` | Botón de confirmación. Crea un run nuevo enlazado al anterior; no reutiliza la ejecución previa. |

### Recuperación y verdad operativa

- Despacho a ClearML primero persiste `run_dispatch_intents`. Si no se confirma
  la tarea o el encolado, el run queda en espera (`AMBIGUOUS`,
  `WAITING_REVIEW`) y no se reintenta a ciegas. Un operador decide tras
  comprobar el backend.
- Los estados `stopped` de ClearML solo se mapean a `CANCELLED` si el job ya
  estaba en `CANCELLING`; un `stopped` no solicitado sigue siendo `FAILED`.
- Las entregas fallidas de Discord/GitHub se reintentan si son transitorias y
  quedan `failed` si son permanentes (por ejemplo un 403 de permisos). El
  admin puede reencolarlas con `POST /api/v1/discord/runs/{id}/replay`; nunca
  se duplica un comentario ni un hilo.
- El recheck de membresía/rol, SHA y política ocurre justo antes de admitir y
  despachar; una revocación entre pasos bloquea el run.
