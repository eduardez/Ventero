# Ventero — cervantes-compute MVP

Plataforma privada de gestión y ejecución de experimentos ML sobre GPUs
aportadas por miembros de CervantesLabs. Panel web administrativo primero;
integración con ClearML OSS existente (namespace `clearml`, chart 7.15.0,
Server 2.0) vía API — sin reinstalar ni tocar el despliegue.

Estado: MVP full-stack TypeScript/SvelteKit con adaptadores REST de ClearML,
scheduler determinista y dispatch fail-closed vía ClearML.

## Estructura

| ruta | contenido |
|---|---|
| `src/routes/(dashboard)/` | Páginas P0: overview, workers, jobs (+ wizard), queues, integrations, settings, users, audit, playground |
| `src/routes/api/v1/` | API: auth, overview, workers, jobs, queue, scheduling/simulate, config, reviews, integrations, users, audit, health |
| `src/lib/server/` | Auth/RBAC, scheduler determinista, ClearML REST client, auditoría |
| `src/lib/db/schema.ts` | Esquema Drizzle PostgreSQL; migraciones SQL en `drizzle/` |
| `configs/` | catálogos de ejemplo (runtimes, workers) |
| `deploy/helm/` | chart `cervantes-compute` (preparación; **no aplicar** sin autorización) |
| `deploy/compose/` | stack dev: postgres + app |
| `scripts/seed-db.js` | seed idempotente: workers fixture + principales dev por rol |
| `tests/` | Vitest: scheduler policy, máquina de estados, placement, manifests, RBAC |

## Desarrollo local

```bash
make setup                   # bun install
make dev                     # docker compose up -> http://localhost:5173
make db:generate && make db:migrate && make db:seed
```

App suelta: `bun run dev` (login por Discord OAuth2 en `/login`).
Checks: `bun run test` (Vitest), `bun run check` (svelte-check), `bun run lint:types` (tsc).

## Flujo de ejecución

login por Discord (`/login`) → crear job (wizard 6 pasos + scheduling
preview) → aprobar (admin/reviewer) → dispatch a ClearML (task + cola;
fail-closed si falta configuración o cola) → logs/eventos/artefactos vía
adaptadores REST → auditoría y playground. La ejecución ClearML real no se
contacta en tests ni sin autorización.

## Reglas

- No tocar el cluster K3s, ClearML, Docker daemon, SELinux, credenciales
  reales, Discord real ni entrenamientos reales sin autorización expresa.
- Sin commit/push salvo autorización del responsable.
- Idiomas: docs repo español, UI inglés, código/comentarios inglés.

Ver `AGENTS.md`, `CONTRIBUTING.md`, `SECURITY.md`, `deploy/helm/cervantes-compute/`.
