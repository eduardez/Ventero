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
6. `SIMULATION_MODE=true` en production ⇒ abort de arranque.

## Backend (Python)

- uv + Python 3.12. `uv run pytest`, `uv run ruff check`, `uv run mypy`.
- Estructura: `config/`, `domain/` (puro, sin framework imports),
  `ports/` (ABCs), `adapters/` (simulated, clearml, github, discord,
  postgres), `security/`, `scheduling/`, `api/`.
- Dominio no importa FastAPI/SQLAlchemy/ClearML. Adapters no contienen
  lógica de negocio; servicios sí.
- Toda mutación de estado de job pasa por `domain.job_state.can_transition`.
- Alembic: migraciones en `backend/migrations/`, down obligatorio.

## Frontend (SvelteKit)

- pnpm + Svelte 5 + TS strict + Tailwind. `pnpm check`, `pnpm test`,
  `pnpm exec playwright test`.
- Cliente de API generado: `scripts/gen-api-client.sh`; regenerar al
  cambiar el contrato OpenAPI, nunca editar a mano
  (`frontend/src/lib/api/schema.d.ts`).

## Tests

- 90% cobertura dominio/políticas, 80% global. Sin manipular cobertura.
- Security tests (escenarios de threat model) siempre en la suite; nunca
  skip sin nota en `docs/report-mvp.md`.
