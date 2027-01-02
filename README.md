# Ventero - cervantes-compute MVP

Private platform for managing and running ML experiments on GPUs contributed by
CervantesLabs members. Admin web console first; integration with the existing
ClearML OSS deployment (namespace `clearml`, chart 7.15.0, Server 2.0) through
its API, without reinstalling or modifying the deployment.

Documentation portal:
[CervantesLabs Wiki](https://github.com/cervanteslabs/infra/wiki) (navigation)
and canonical docs in
[`cervanteslabs/infra/docs`](https://github.com/cervanteslabs/infra/tree/main/docs).

Status: full-stack TypeScript/SvelteKit MVP with ClearML REST adapters,
fail-closed enqueueing to ClearML-managed queues (ClearML schedules and assigns
workers) and an explicit development-only simulation backend. Discord OAuth2
and signed `/ventero` interactions are implemented for the DEV guild;
production Discord interactions remain disabled until a pilot ADR and
production configuration exist. PR execution runs (`/ventero run pr:<ref>`)
have a lab-validated DEV chain (V-1187/V-1188: ClearML queue, Maritornes
supervised ClearML Agent, GitHub App comment) with a transactional delivery
outbox; production remains closed.

## Features

- Admin console for the full job lifecycle: overview, workers, jobs, queues,
  nodes, enroll, integrations, settings, users, audit, playground.
- ClearML discovery of workers (`syncClearmlWorkers()`) into the local
  inventory, preserving local policy states, run by `ventero.worker-discovery`.
- PR runs (DEV): `run pr:` / `status run:` / `cancel run:` / `rerun run:` in
  Discord, admission policy, one active run per PR, thread + PR-comment
  delivery through `run_deliveries`, and an operator replay route guarded by
  `config:write` + MFA TOTP + same-origin. Real ClearML dispatch requires
  `VENTERO_RUNS_DISPATCH_ENABLED=true`; ops doc `docs/discord/github-clearml.md`.
- Design system: Figtree Variable + JetBrains Mono, flat neutral dark palette
  with `.light` theme, oklch state colors, Phosphor-bold embedded icons; see
  `DESIGN.md`.

## Structure

| path | contents |
|---|---|
| `src/routes/(dashboard)/` | Pages: overview, workers, jobs (+ wizard and detail), queues, nodes, enroll, integrations, settings, users, audit, playground |
| `src/routes/api/v1/` | API: auth, overview, workers (+ actions), jobs (+ logs/metrics/artifacts/actions), attempts (+ finish/events/artifacts), queue, scheduling/simulate, config (+ rollback), reviews, integrations (+ test-connection), users, audit, nodes (+ revoke), enroll, node (heartbeat/inventory/reconcile/renew), outbox, uploads/[token], health, Discord interactions/config/health, `discord/runs/[id]/replay` |
| `src/lib/server/` | Auth/RBAC/MFA, Discord OAuth2 + signed interactions, pg-boss reconciliation, ClearML REST client + worker discovery, GitHub App client, PR runs service/worker/outbox, dev simulation, mTLS nodes, audit |
| `src/lib/db/schema.ts` | Drizzle PostgreSQL schema; SQL migrations in `drizzle/` (0000–0006, the runs tables in 0005/0006) |
| `contracts/` | OpenAPI contract and JSON Schema for the manifest |
| `docs/` | Architecture, ADRs, roadmap, threat model, limitations, guides, MVP report |
| `devlog/` | Development session log |
| `deploy/helm/` | `cervantes-compute` chart (preparation; **do not apply** without authorization) |
| `deploy/compose/` | dev stack: postgres + app (simulation enabled) |
| `examples/` | Example manifests (GPU smoke and PyTorch training) |
| `tests/` | Vitest (28 files / 135 tests): domain, admission, nodes, simulation, Discord/OAuth offline, ClearML workers, PR runs and recovery (`run-parse`, `run-policy`, `runs-format`, `runs-service`, `runs-recovery-db`, `delivery-recovery`) |

## Local development

```bash
make setup                   # bun install
make dev                     # docker compose up -> http://localhost:5173
make db:generate && make db:migrate
```

Standalone app: `bun run dev`. No authentication fallback exists: `/login`
stays on the login page and protected routes fail closed until
`DISCORD_CLIENT_ID/SECRET/GUILD_ID` and `DISCORD_ROLE_*` are configured and
OAuth2 maps guild roles. Discord DEV setup, signed interactions and command
registration are documented in `docs/discord/`; production remains blocked as
described in that folder and `docs/deployment-guide.md`.

Checks: `bun run check` (svelte-check), `bun run lint:types` (tsc),
`bun run test` (Vitest; 28 files / 135 tests), `bun run build`.

Explicit simulation (development only; `APP_ENV=production` rejects it):

```bash
SIMULATION_MODE=true SIMULATION_STEP_MS=200 bun run dev
```

## Execution flow

Login -> create job (`VALIDATING`; `/jobs/new`, `POST /api/v1/jobs`, the wizard
and job lifecycle actions require `jobs:launch:admin`/admin capabilities) ->
validate (`PENDING_REVIEW` + review) -> approve/dispatch (enqueue task in
ClearML or explicit simulation; ClearML chooses the worker) -> logs via SSE,
events, attempts, metrics, and artifacts -> audit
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
