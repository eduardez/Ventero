# Guía de desarrollo — Ventero

## Requisitos

- Bun 1.4+ (gestor y runtime de dev).
- Node 20+ para el build de producción.
- PostgreSQL 16 accesible (local o `docker compose`).

## Arranque local

```bash
make setup
make db:migrate
bun run dev
```

No hay auto-login ni fallback de desarrollo. Para entrar, configura
`DISCORD_CLIENT_ID/SECRET/GUILD_ID` y `DISCORD_ROLE_*` y usa el login OAuth2;
sin esa configuración la app falla cerrado. Mantén `APP_ENV=development` para
el flujo DEV. Las interacciones firmadas `/ventero` y el registro de comandos
son exclusivamente DEV (`docs/discord/instalacion-dev.md`); producción sigue
cerrada hasta el ADR de piloto.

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

## Runs de PR (DEV)

- Comando Discord `/ventero run pr:<ref>` (más `status run:<id>`,
  `cancel run:<id>`, `rerun run:<id>`); referencia operativa en
  `docs/discord/github-clearml.md` y anexo de `docs/discord/PDR.md`.
- Configuración en `config_revisions`: claves `runs.projects` (repositorio por
  canal) y `runs.profiles` (perfiles aprobados con versión y digest).
- Código: `src/lib/server/runs/` (config, parse, policy, service, store,
  delivery, worker, format, identity, types), cliente GitHub App en
  `src/lib/server/github/client.ts`, ruta de replay
  `src/routes/api/v1/discord/runs/[id]/replay/`.
- Despacho a ClearML desactivado por defecto:
  `VENTERO_RUNS_DISPATCH_ENABLED=true` para habilitarlo; en tests y CI se queda
  apagado y no se contacta GitHub ni ClearML.
- Tests: `bun run test tests/run-parse.test.ts tests/run-policy.test.ts
  tests/runs-format.test.ts tests/runs-service.test.ts`
  (`tests/clearml-cancel-mapping.test.ts` cubre el mapeo de cancelación; la
  suite completa es 28 archivos / 135 tests). ClearML asigna el worker: no hay
  que reservar workers en Ventero.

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
- La base no se puebla con datos de ejemplo; workers, plantillas y política de
  proyectos se crean por los flujos operativos.

## Convenciones

- Código/comentarios/UI y documentación fuera de `docs/` en inglés; documentación
  bajo `docs/` en español.
- Toda mutación de job pasa por `transitionJob`/`canTransition`.
- Sin efectos externos en tests: bloquear ClearML/Discord/GitHub reales.
- No commit/push sin autorización expresa.
