# ADR-0004 — Integración Discord solo DEV con frontera firmada

Estado: aceptado (DEV). Producción bloqueada hasta ADR de piloto.

## Contexto

Se necesita login OAuth2 con rol resuelto, lanzamiento simulado solo admin,
bloqueo de lanzamiento web/API para usuarios ordinarios y sumisiones firmadas
desde Discord sin GPU real ni ClearML de producción.

## Decisión

- `ROLE_CAPABILITIES` deja a researcher con `jobs:read:own` y a reviewer en
  solo lectura. No existe ruta web/API de lanzamiento para ellos.
- Las interacciones firmadas viven en `src/routes/api/v1/discord/interactions`
  con firma Ed25519 sobre timestamp + cuerpo crudo, deduplicación por
  `(application_id, interaction_id)`, y respuestas efímeras.
- La confirmación de sumisión revalida rol en vivo, kill switch y modo
  simulación, y admiten un único job (`origin=DISCORD`).
- Solo DEV: `discordBotConfig` y `discordRegistrationAllowlist` rechazan
  `APP_ENV=production`; las sumisiones exigen `VENTERO_EXECUTION_MODE=simulation`
  (prohibido en producción).
- Cancelación veraz: `RUNNING`/`STARTING`/`QUEUED` → `CANCELLING` hasta
  confirmación del ejecutor.
- Anexo 01 (PR runs): `/ventero run pr:<ref>` con `status run:<id>`,
  `cancel run:<id>` y `rerun run:<id>` implementados según
  `docs/discord/github-clearml.md` y el anexo de `docs/discord/PDR.md`. Un solo
  run admitido activo por PR (`runs.active_key` único); el despacho real a
  ClearML queda tras `VENTERO_RUNS_DISPATCH_ENABLED` (apagado por defecto).

## Consecuencias

- La UI de jobs oculta controles de creación y ciclo de vida a no-admin y
  `/jobs/new` responde 403.
- El registro de comandos es explícito, por guild DEV, con snapshot y rollback;
  nunca global.
- Producción requiere ADR de piloto, revisión de amenazas y configuración de
  endpoint público.
- Los runs de PR añaden dependencias externas (GitHub App + API ClearML) cuyo
  egress no existe todavía en las NetworkPolicies del chart; en producción
  quedan bloqueados por diseño.
