# Guía de despliegue — Ventero

> Preparación y documentación. No aplicar Helm ni desplegar sin autorización
> expresa del responsable.

## Imagen

```bash
docker build -t ghcr.io/eduardez/cervantes-compute:0.1.0 .
```

El `Dockerfile` compila con Bun y ejecuta `build/index.js` con Node 20 en Alpine,
usuario no root y filesystem de solo lectura (solo `/tmp` escribible).

## Stack local (compose)

```bash
docker compose -f deploy/compose/docker-compose.yml up --build
```

Servicios: `postgres:16-alpine` y `app` en `http://localhost:5173`. El compose de
desarrollo fija `SIMULATION_MODE=true`; nunca usar esa configuración en
producción.

## Kubernetes (chart `deploy/helm/cervantes-compute`)

- `values.yaml` fija `APP_ENV=production` y `SIMULATION_MODE="false"`.
- Secretos externos: `cervantes-compute-db`, `cervantes-compute-secrets`,
  `cervantes-compute-node-ca` (CA interna de nodos).
- NetworkPolicies restringen ingress a ingress-nginx/monitoring y egress a DNS,
  Postgres y ClearML. No hay egress HTTPS a Discord.
- `serviceMonitor.enabled=false` por defecto.
- Discord en producción está bloqueado por diseño: `discordBotConfig()` y
  `discordRegistrationAllowlist()` rechazan `APP_ENV=production` (`404`/`403`),
  las sumisiones exigen simulación (prohibida en producción) y
  `/api/v1/discord/health` reporta `production_ready: false`. El chart tampoco
  inyecta `DISCORD_INTERACTIONS_ENABLED`, `DISCORD_PUBLIC_KEY`,
  `DISCORD_BOT_TOKEN`, `DISCORD_ALLOWED_CHANNEL_IDS`,
  `DISCORD_SUBMISSIONS_ENABLED` ni IDs de roles. Un piloto requiere ADR,
  política `official`/plantillas, secretos, egress a Discord y pruebas antes de
  habilitar el endpoint.

Validación local sin aplicar:

```bash
helm lint deploy/helm/cervantes-compute
helm template cervantes-compute deploy/helm/cervantes-compute
```

## Variables relevantes

| Variable | Uso |
|---|---|
| `APP_ENV` | `development` o `production`; producción rechaza simulación |
| `DATABASE_URL` | Cadena PostgreSQL (fuente de verdad) |
| `SIMULATION_MODE` | `true` solo desarrollo; opt-in explícito |
| `SIMULATION_STEP_MS` | Retardo entre pasos simulados (0–60000) |
| `VENTERO_DISABLE_SCHEDULER` | `1` desactiva pg-boss runtime |
| `VENTERO_MFA_SECRET` | Secreto base32 TOTP para lanzamiento admin |
| `DISCORD_CLIENT_ID/SECRET/GUILD_ID`, `DISCORD_ROLE_*` | OAuth2 y mapeo de roles; en producción su ausencia falla cerrado (sin auto-admin) |
| `DISCORD_INTERACTIONS_ENABLED`, `DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN`, `DISCORD_ALLOWED_CHANNEL_IDS`, `DISCORD_SUBMISSIONS_ENABLED` | Interacciones firmadas y kill switch; solo DEV (`APP_ENV=development`) |
| `CLEARML_API_*` | Backend de ejecución real; ausente ⇒ 503 fail-closed |
| `MARITORNES_CA_KEY/CERT` | Material CA para certificados de nodos |
