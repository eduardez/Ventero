# Limitaciones conocidas — Ventero MVP

- **Sesiones en memoria**: `src/lib/server/auth/session.ts` usa un `Map` en
  `globalThis`; válido para un solo proceso. Reinicio o múltiples réplicas
  invalidan sesiones.
- **Auto-admin sin Discord**: solo en desarrollo (`APP_ENV` distinto de
  `production`; `NODE_ENV=production` sin `APP_ENV` también queda cerrado), si
  faltan `DISCORD_CLIENT_ID/SECRET/GUILD_ID`, la app autentica como admin local.
  En producción ese fallback está deshabilitado y la falta de OAuth falla
  cerrado.
- **OAuth2 Discord, interacciones DEV y GitHub App**: el flujo OAuth2 y la
  frontera firmada `/ventero` están implementados y cubiertos por pruebas
  offline; no se ha contactado ningún servicio real. Interacciones y registro
  de comandos son solo `APP_ENV=development`; `APP_ENV=production` devuelve
  `404`/`403` y `/api/v1/discord/health` publica `production_ready: false`.
  Las sumisiones DEV exigen `VENTERO_EXECUTION_MODE=simulation` y crean jobs
  `origin=DISCORD`, `environment=development`, `official=false`; no existe
  política de producción para `official`, plantillas o dispatch. No hay
  resolución automática de repos/commits.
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
- **Simulación**: solo desarrollo; no sustituye una ejecución real de GPU.
- **Nodos Maritornes**: enrollment/certificados implementados y probados con CA
  local y Postgres; no se ha contactado Cloudflare ni un nodo real.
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
