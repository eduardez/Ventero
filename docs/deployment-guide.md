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
  Postgres y ClearML.
- `serviceMonitor.enabled=false` por defecto.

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
| `DISCORD_*` | OAuth2/roles; ausentes ⇒ auto-admin de desarrollo |
| `CLEARML_API_*` | Backend de ejecución real; ausente ⇒ 503 fail-closed |
| `MARITORNES_CA_KEY/CERT` | Material CA para certificados de nodos |
