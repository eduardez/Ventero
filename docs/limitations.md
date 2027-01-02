# Limitaciones conocidas — Ventero MVP

- **Sesiones en memoria**: `src/lib/server/auth/session.ts` usa un `Map` en
  `globalThis`; válido para un solo proceso. Reinicio o múltiples réplicas
  invalidan sesiones.
- **Sin fallback de autenticación**: si falta la configuración OAuth2 de
  Discord o no hay sesión válida, login y operaciones protegidas fallan cerrado
  en cualquier entorno.
- **OAuth2 Discord, interacciones DEV y GitHub App**: la frontera firmada
  `/ventero` está cubierta por pruebas offline; no se ha ejercido una
  interacción real de Discord. GitHub App real y comentario de PR único se
  verificaron en laboratorio (V-1187/V-1188, PR #2 sandbox); el flujo OAuth2
  no se ha probado contra Discord real. Interacciones y registro de comandos
  son solo `APP_ENV=development`; `APP_ENV=production` devuelve `404`/`403` y
  `/api/v1/discord/health` publica `production_ready: false`. Las sumisiones DEV
  exigen `VENTERO_EXECUTION_MODE=simulation` y crean jobs `origin=DISCORD`,
  `environment=development`, `official=false`; no existe política de producción
  para `official`, plantillas o dispatch. La resolución de PR/commit reales vía
  GitHub App solo está validada en DEV/laboratorio, sin despliegue ni egress en
  el chart.
- **Despliegue de Discord en producción**: el chart Helm fija
  `APP_ENV=production` y `SIMULATION_MODE="false"`, pero no inyecta
  `DISCORD_INTERACTIONS_ENABLED`, `DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN`,
  `DISCORD_ALLOWED_CHANNEL_IDS`, `DISCORD_SUBMISSIONS_ENABLED`, ni IDs de
  roles; su NetworkPolicy solo permite egress DNS/PostgreSQL/ClearML. No hay
  egress HTTPS a Discord ni ADR de piloto. Producción permanece bloqueada por
  diseño hasta definir esa política, secretos, egress y pruebas.
- **ClearML**: dispatch y métricas dependen de su API; sin credenciales el modo
  real falla cerrado. El reconciliador consulta `tasks.get_by_id` cada minuto
  cuando ClearML está configurado y avanza jobs locales abiertos; los intentos
  ClearML no tienen lease local propio. La ingesta histórica completa de series
  ClearML no está cableada al dashboard (se muestran métricas locales/simuladas).
- **Descubrimiento de workers**: `syncClearmlWorkers()` ya sincroniza el
  inventario local desde ClearML (idempotente, preserva `PAUSED`/`DRAINING`/
  `QUARANTINED`/`PENDING_APPROVAL`) y el handler `ventero.worker-discovery` lo
  ejecuta; sin credenciales ClearML el sync no aporta datos y el inventario
  sigue siendo solo local. No hay backoff ni tolerancia a fallos productiva, y
  las métricas por worker siguen dependiendo de la API ClearML (no cableadas).
- **PR runs (anexo 01)**: cadena real verificada en laboratorio con ClearML
  (`executionMode=clearml`) y GitHub App real (V-1187/V-1188), pero producción
  sigue bloqueada. El despacho real a ClearML solo ocurre con
  `VENTERO_RUNS_DISPATCH_ENABLED=true` (apagado por defecto); el chart Helm no
  inyecta `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_PATH`,
  `GITHUB_APP_INSTALLATION_ID`, `GITHUB_API_HOST`, `GITHUB_WEBHOOK_SECRET` ni
  `VENTERO_RUNS_DISPATCH_ENABLED`, y su NetworkPolicy no abre egress a GitHub.
  `POST /api/v1/discord/runs/{id}/replay` exige `config:write` + MFA TOTP +
  mismo origen.
- **Simulación**: solo desarrollo; no sustituye una ejecución real de GPU.
- **Nodos Maritornes**: enrollment/certificados implementados y probados con CA
  local y Postgres; enrollment real de Israfel con mTLS en entorno de
  laboratorio (`evidence/enrollment.log`). Cloudflare/ingress de producción no
  aplicados ni probados.
- **pg-boss**: el runtime se registra en `init`; si la base de datos no está
  disponible al arrancar queda un aviso y el dashboard sigue operando con
  lecturas DB. El reconciliador se puede desactivar con
  `VENTERO_DISABLE_SCHEDULER=1`.
- **Aislamiento**: contenedores Docker no bastan para código no confiable;
  `TRUSTED_SMOKE`/`REVIEWED_RESEARCH`/`DEDICATED_SECURE` requieren revisión
  humana y controles de nodo.
- **E2E navegador**: `test:e2e` no tiene suite Playwright versionada; smoke
  documentado manualmente y tests de dominio/API en Vitest.
- **Métricas del sistema**: `/metrics` Prometheus no está expuesto; el chart deja
  `serviceMonitor` preparado pero desactivado.

## Redacción de logs (best-effort)

El saneado de logs de entrenamiento hacia Discord (`/ventero logs`, hilo del
run) y hacia el extracto `<details>` del comentario de PR (solo con
`logExcerptPublic: true` en el perfil) es **best-effort**: cubre códigos de
control/ANSI, menciones, markdown, triggers de slash y patrones comunes de
secretos (`Bearer`, `ghp_`, `glpat-`, `AKIA…`, `api_key=`, claves ClearML,
IPs/hosts internos). No sustituye la higiene de no escribir secretos en los
logs. Los logs completos nunca salen de ClearML ni se persisten en Ventero.
