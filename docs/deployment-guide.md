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
- Runs de PR bloqueados en producción por la misma razón: el chart no inyecta
  `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_PATH`, `GITHUB_APP_INSTALLATION_ID`,
  `GITHUB_API_HOST`, `GITHUB_WEBHOOK_SECRET` ni
  `VENTERO_RUNS_DISPATCH_ENABLED`, y la NetworkPolicy no abre egress HTTPS a
  GitHub. El despacho a ClearML queda apagado por defecto.

## Worker de runs

`runLoopOnce()` (`src/lib/server/runs/worker.ts`) drena `run_deliveries`
(hilo de Discord + comentario en el PR) con lease y reintentos; el scheduler
lo invoca en cada ciclo y el handler pg-boss `ventero.runs` admite un `limit`
explícito. El despacho es idempotente: la intención se persiste en
`run_dispatch_intents` con un `attempt_marker` único antes de crear/encolar la
tarea en ClearML, de modo que una respuesta perdida se reconcilia en vez de
reencolarse a ciegas. `POST /api/v1/discord/runs/{id}/replay` (exige
`config:write`, MFA TOTP y mismo origen) reencola entregas fallidas y libera
soportes de despacho `AMBIGUOUS` sin arrancar cómputo. Operación detallada:
`docs/discord/github-clearml.md`.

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
| `VENTERO_ADMIN_DISCORD_IDS` | Allowlist env-only (IDs decimales de usuario Discord separados por coma) que concede rol admin de dashboard tras verificar identidad OAuth2. Vacío = ningún admin. Entradas vacías, no decimales o duplicadas fallan cerrado al arrancar. No escribible desde la UI web |
| `DISCORD_CLIENT_ID/SECRET/GUILD_ID`, `DISCORD_ROLE_*` | OAuth2 y mapeo de roles de ejecución (interacciones Discord); `DISCORD_ROLE_ADMIN` ya NO concede admin de dashboard. En producción su ausencia falla cerrado (sin auto-admin) |
| `DISCORD_INTERACTIONS_ENABLED`, `DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN`, `DISCORD_ALLOWED_CHANNEL_IDS`, `DISCORD_SUBMISSIONS_ENABLED` | Interacciones firmadas y kill switch; solo DEV (`APP_ENV=development`) |
| `CLEARML_API_*` | Backend de ejecución real; ausente ⇒ 503 fail-closed |
| `MARITORNES_CA_KEY/CERT` | Material CA para certificados de nodos |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_PATH`, `GITHUB_APP_INSTALLATION_ID` | GitHub App de PR runs (JWT de app + token de instalación); el chart no los inyecta |
| `GITHUB_API_HOST` | Host de la API GitHub (por defecto `https://api.github.com`) |
| `GITHUB_WEBHOOK_SECRET` | Secreto de webhook de GitHub; el chart no lo inyecta |
| `VENTERO_RUNS_DISPATCH_ENABLED` | `true` habilita despacho real de runs a ClearML; por defecto `false` |
