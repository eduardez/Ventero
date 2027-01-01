# Operación — Ventero × Discord

## Salud

`GET /api/v1/discord/health` (requiere `config:read`, admin) devuelve
`app_env`, `execution_mode`, `oauth`, `interactions`, `registration`,
`checks`, `dev_ready` y `production_ready: false` documentado. Nunca muestra
secretos.

## Kill switch de sumisiones

- Variable de entorno `DISCORD_SUBMISSIONS_ENABLED`: reintento rápido a nivel
  de proceso.
- Configuración `discord.submissions.enabled` en PostgreSQL:
  `PUT /api/v1/discord/config` (admin + `config:write` + mismo origen) con
  `{"submissions_enabled": false}`. Registra auditoría
  `discord.submissions_switch`.

Con `false`, `ping`, `whoami`, `jobs`, `status`, `cancel`, `results` siguen
disponibles; submit/preview/confirm se cierran.

## Diagnóstico habitual

| Síntoma | Causa probable | Acción |
|---|---|---|
| Endpoint 401 | Firma inválida o reloj desviado | Verificar `DISCORD_PUBLIC_KEY`, NTP; repetir PING |
| Endpoint 404 | Interacciones deshabilitadas o no DEV | `DISCORD_INTERACTIONS_ENABLED=true`, `APP_ENV=development` |
| `403` en `/jobs/new` | Rol sin `jobs:launch:admin` | Esperado para researcher/reviewer |
| Confirmación sin job | Kill switch, simulación apagada o rol revocado | Ver auditoría `discord.dispatch_denied` |
| Job en `CANCELLING` | Falta confirmación del ejecutor | En DEV, `scheduleSimulation` avanza al siguiente paso |
| Segunda aplicación de comandos reescribe | No debería ocurrir | Comparar con `plan`; revisar forma canónica |

## Secretos

`DISCORD_CLIENT_SECRET`, `DISCORD_BOT_TOKEN` y `DISCORD_PUBLIC_KEY` no se
registran en logs, documentos ni chat. Configuración local en `~/.config` o
`.env` con modo 600.

## Recuperación de comandos

`bun run discord:commands:rollback` restaura las definiciones previamente
gestionadas de la guild DEV y conserva comandos no gestionados.


## PR runs

- Estado operativo: `/ventero status run:<id>` o el hilo del run. La outbox
  (`run_deliveries`) y la tabla de runs son la verdad; no se deduce éxito de
  una respuesta HTTP a Discord.
- Fallos de entrega permanentes (403/401, configuración ausente) quedan
  `failed`; un admin puede reencolarlos con
  `POST /api/v1/discord/runs/{id}/replay` (MFA + same-origin) sin duplicar
  comentario ni hilo.
- Intentos de despacho sin confirmar quedan `AMBIGUOUS` en
  `run_dispatch_intents` y el run en `WAITING_REVIEW`. No se despachan de
  nuevo automáticamente; comprobar la tarea en ClearML y liberar el intento.
- Si el hilo está archivado, el worker lo desarchiva y se une antes de
  publicar. Si falta el mensaje padre, la entrega queda degradada y no se crea
  otro hilo silenciosamente.
- Rollback: `VENTERO_RUNS_DISPATCH_ENABLED=false` y
  `discord.submissions.enabled=false`; los runs abiertos se reconcilian sin
  nuevos despachos.
- Referencia completa: `docs/discord/github-clearml.md`.
