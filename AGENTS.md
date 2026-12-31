# AGENTS.md — Ventero (cervantes-compute)

Convenciones para agentes que trabajan en este repositorio.

## Idiomas

- Código, identificadores, mensajes de error, comentarios: **inglés**.
- Documentación del repositorio (`docs/`, README, ADRs): **español**.
- UI strings: **inglés**.

## Reglas duras

1. **Sin efectos externos**: no contactar ClearML/Discord/GitHub reales, no
   aplicar Helm, no `docker push`, no entrenamientos reales. La suite debe
   pasar con red externa bloqueada.
2. **Sin commit/push** salvo autorización expresa del responsable.
3. **ClearML existente intocable**: integrarse vía SDK/API; cambios en
   NetworkPolicies del namespace `clearml` solo documentados, nunca
   aplicados.
4. PostgreSQL es la fuente de verdad (jobs, reservas, config operativa,
   auditoría). ClearML es el backend de ejecución, no la fuente de verdad.
5. Fail-closed: Discord caído ⇒ operaciones privilegiadas denegadas.
   `X-Discord-User-ID` jamás autentica a nadie.
6. ClearML caído o sin configurar ⇒ dispatch falla cerrado sin marcar el job
   como encolado.

## Backend (TypeScript / SvelteKit)

- Full-stack: API en `src/routes/api/v1/`, servicios en `src/lib/server/`.
- `src/lib/schemas/domain.ts` es la única fuente de estados, transiciones,
  trust placement y capabilities; toda mutación de job pasa por
  `canTransition` (vía `transitionJob`).
- Checks: `bun run check`, `bun run lint:types`, `bun run test`.
- Drizzle: esquema `src/lib/db/schema.ts`, migraciones en `drizzle/`
  (`make db:generate`, `make db:migrate`, `make db:seed` vía
  `scripts/seed-db.js`).
- RBAC fail-closed: `resolveSession`/`requireCapability`; sin cookie → 401.
  `X-Discord-User-ID` jamás autentica. Lifecycle: `src/routes/api/v1/jobs/[id]/[action]/+server.ts`.

## Frontend (SvelteKit)

- Bun + Svelte 5 + TS strict + Tailwind + TanStack Query.
- Páginas en `src/routes/(dashboard)/`; UI strings en inglés.
- `bun run check`, `bun run test`, `bun run test:e2e`.

## Tests

- 90% cobertura dominio/políticas, 80% global. Sin manipular cobertura.
- Security tests (escenarios de threat model) siempre en la suite; nunca
  skip sin nota en `docs/report-mvp.md`.
