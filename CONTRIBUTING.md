# Contributing to Ventero

Read `AGENTS.md` and `README.md` first.

## Workflow

1. Create a descriptive branch from `main`.
2. Run `bun run check && bun run lint:types && bun run test && bun run build`.
3. If you changed the API, update `contracts/openapi/openapi.json` and
   `contracts/schemas/cervantes-manifest-v1.json` in the same change.
4. If you changed the data schema, run `make db:generate` and add the migration
   under `drizzle/` (never edit snapshots by hand).
5. Open a PR explaining what changed and why; no external effects (see
   `AGENTS.md`).

## Conventions

- Every job mutation goes through `transitionJob`/`canTransition`
  (`src/lib/schemas/domain.ts`).
- Code, comments, error messages, UI, skills, and documentation outside
  `docs/` are English; documentation under `docs/` is Spanish.
- Tests use no external network: real ClearML/Discord/GitHub are blocked.
  Simulation (`SIMULATION_MODE`) is for development only.
- No commit/push without explicit authorization from the owner.

## Contracts

`contracts/openapi/openapi.json` and
`contracts/schemas/cervantes-manifest-v1.json` are versioned MVP contracts;
keep them synchronized with the routes and manifest.
