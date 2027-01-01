# Ventero - cervantes-compute MVP

Private platform for managing and running ML experiments on GPUs contributed by
CervantesLabs members. Admin web console first; integration with the existing
ClearML OSS deployment (namespace `clearml`, chart 7.15.0, Server 2.0) through
its API, without reinstalling or modifying the deployment.

Status: full-stack TypeScript/SvelteKit MVP with ClearML REST adapters,
deterministic scheduler, fail-closed dispatch through ClearML, and an explicit
development-only simulation backend. Discord OAuth2 and signed `/ventero`
interactions are implemented for the DEV guild; production Discord interactions
remain disabled until a pilot ADR and production configuration exist.

## Structure

| path | contents |
|---|---|
| `src/routes/(dashboard)/` | Pages: overview, workers, jobs (+ wizard and detail), queues, nodes, enroll, integrations, settings, users, audit, playground |
| `src/routes/api/v1/` | API: auth, overview, workers, jobs (+ logs/metrics/artifacts/actions), queue, scheduling/simulate, config, reviews, integrations, users, audit, nodes, enroll, node, health, Discord interactions/config/health |
| `src/lib/server/` | Auth/RBAC/MFA, Discord OAuth2 + signed interactions, deterministic scheduler + pg-boss runtime, ClearML REST client, dev simulation, mTLS nodes, audit |
| `src/lib/db/schema.ts` | Drizzle PostgreSQL schema; SQL migrations in `drizzle/` |
| `contracts/` | OpenAPI contract and JSON Schema for the manifest |
| `docs/` | Architecture, ADRs, roadmap, threat model, limitations, guides, MVP report |
| `devlog/` | Development session log |
| `deploy/helm/` | `cervantes-compute` chart (preparation; **do not apply** without authorization) |
| `deploy/compose/` | dev stack: postgres + app (simulation enabled) |
| `examples/` | Example manifests (GPU smoke and PyTorch training) |
| `scripts/seed-db.js` | Idempotent seed: fixture workers + dev principals by role |
| `tests/` | Vitest: domain, scheduler, admission, nodes, simulation, Discord/OAuth offline suites |

## Local development

```bash
make setup                   # bun install
make dev                     # docker compose up -> http://localhost:5173
make db:generate && make db:migrate && make db:seed
```

Standalone app: `bun run dev`. In development, without Discord credentials
configured, `/login` redirects to `/overview` with a local admin. Production
never enables that fallback: missing OAuth configuration fails closed. With
`DISCORD_CLIENT_ID/SECRET/GUILD_ID` and `DISCORD_ROLE_*` configured, OAuth2 maps
guild roles. Discord DEV setup, signed interactions and command registration
are documented in `docs/discord/`; production remains blocked as described in
that folder and `docs/deployment-guide.md`.

Checks: `bun run check` (svelte-check), `bun run lint:types` (tsc),
`bun run test` (Vitest), `bun run build`.

Explicit simulation (development only; `APP_ENV=production` rejects it):

```bash
SIMULATION_MODE=true SIMULATION_STEP_MS=200 bun run dev
```

## Execution flow

Login -> create job (`VALIDATING`; `/jobs/new`, `POST /api/v1/jobs`, the wizard
and job lifecycle actions require `jobs:launch:admin`/admin capabilities) ->
validate (`PENDING_REVIEW` + review) -> approve/dispatch to ClearML or
simulation -> logs via SSE, events, attempts, metrics, and artifacts -> audit
and playground. Researchers have `jobs:read:own`; reviewers are read-only for
jobs, workers, queue and audit. Discord research submissions enter only through
the signed DEV `/ventero` boundary and create `origin=DISCORD`,
`environment=development`, `official=false` jobs. Without simulation and
ClearML configuration, dispatch returns 503 fail-closed. Real ClearML execution
is never contacted in tests or without authorization.

## Rules

- Do not touch the K3s cluster, ClearML, the Docker daemon, SELinux, real
  credentials, real Discord, or real training jobs without explicit
  authorization.
- No commit/push without the owner's authorization.
- Languages: docs under `docs/` are Spanish; code, comments, UI, skills, and
  all other documentation are English.

See `AGENTS.md`, `CONTRIBUTING.md`, `SECURITY.md`, `docs/`, and
`deploy/helm/cervantes-compute/`.
