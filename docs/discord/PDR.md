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
