# Guía de desarrollo — Ventero

## Requisitos

- Bun 1.4+ (gestor y runtime de dev).
- Node 20+ para el build de producción.
- PostgreSQL 16 accesible (local o `docker compose`).

## Arranque local

```bash
make setup
make db:migrate
make db:seed
bun run dev
```

Sin credenciales Discord en desarrollo, la app entra como admin de desarrollo
(`/login` redirige a `/overview`). Ese fallback está deshabilitado con
`APP_ENV=production` (o `NODE_ENV=production` si `APP_ENV` no está definido).
Para probar el login OAuth2, configura `DISCORD_CLIENT_ID/SECRET/GUILD_ID` y
`DISCORD_ROLE_*`; mantén `APP_ENV=development` para el flujo DEV. Las
interacciones firmadas `/ventero` y el registro de comandos son exclusivamente
DEV (`docs/discord/instalacion-dev.md`); producción sigue cerrada hasta el ADR
de piloto.

## Modo simulación

```bash
SIMULATION_MODE=true SIMULATION_STEP_MS=200 bun run dev
```

- Crear job: `POST /api/v1/jobs` (wizard o API) → estado `VALIDATING`.
- Validar: `POST /api/v1/jobs/:id/validate` → `PENDING_REVIEW` + review pendiente.
- Aprobar y despachar: `POST /api/v1/jobs/:id/approve` o `/dispatch`.
- El job recorre `WAITING_FOR_RESOURCES → QUEUED → STARTING → RUNNING → COMPLETED`
  y emite logs, métricas, artefactos y outbox.
- `params.simulate_fail=true` o `params.simulate_timeout=true` fuerzan desenlaces.

Sin `SIMULATION_MODE` y sin ClearML configurado, dispatch devuelve 503.

## Tests y checks

```bash
bun run check
bun run lint:types
bun run test
bun run build
```

`VENTERO_DISABLE_SCHEDULER=1` evita registrar pg-boss en tests/CI.

## Base de datos

- Esquema: `src/lib/db/schema.ts`.
- Migraciones: `drizzle/` (`make db:generate`, `make db:migrate`).
- Seed idempotente: `scripts/seed-db.js` (`make db:seed`).

## Convenciones

- Código/comentarios/UI y documentación fuera de `docs/` en inglés; documentación
  bajo `docs/` en español.
- Toda mutación de job pasa por `transitionJob`/`canTransition`.
- Sin efectos externos en tests: bloquear ClearML/Discord/GitHub reales.
- No commit/push sin autorización expresa.
