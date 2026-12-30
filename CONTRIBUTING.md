# Contribuir a Ventero

Lee primero `AGENTS.md` y `README.md`.

## Flujo

1. Rama descriptiva desde `main`.
2. `cd backend && uv run ruff check && uv run mypy && uv run pytest`.
3. `cd frontend && pnpm check && pnpm test && pnpm exec playwright test`.
4. Si cambiaste la API: regenera el contrato
   (`make export-openapi`) y el cliente TS (`scripts/gen-api-client.sh`).
5. Si cambiaste el esquema de datos: migración Alembic up **y** down.
6. PR describiendo qué y por qué; sin efectos externos (ver `AGENTS.md`).

## Reglas de protected files

`contracts/openapi/openapi.json` y `frontend/src/lib/api/schema.d.ts` se
generan: nunca editar a mano.
