# Limitaciones conocidas — Ventero MVP

- **Sesiones en memoria**: `src/lib/server/auth/session.ts` usa un `Map` en
  `globalThis`; válido para un solo proceso. Reinicio o múltiples réplicas
  invalidan sesiones.
- **Auto-admin sin Discord**: si faltan `DISCORD_CLIENT_ID/SECRET/GUILD_ID`, la
  app autentica como admin local. No exponer a Internet así; configurar Discord
  en producción.
- **OAuth2 Discord y GitHub App**: adaptadores y variables presentes; no se ha
  contactado ningún servicio real. No hay resolución automática de repos/commits.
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
