# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

CervantesLabs members running ML experiments on GPUs contributed to the pool, plus admins and reviewers operating the fleet. Primary jobs: submit a job through validation and review, watch workers and queues, query audit history, and exercise the API from the playground. Use is a desk console, including outside business hours. Not a marketing audience.

## Product Purpose

Ventero (`cervantes-compute`) is the operator surface over the job lifecycle: submit → validate → review → dispatch → monitor → audit, against a ClearML execution backend. PostgreSQL is the source of truth; ClearML is the execution backend and never the record.

Success: the operator can see, without guessing, which workers are available, which jobs are waiting, running, done, or blocked, and can advance or stop a job through the server-side state machine.

## Positioning

Fail-closed operator console for a contributed-GPU fleet. It integrates with the existing ClearML deployment via API and never reinstalls or modifies it. Privileged operations fail closed when Discord or ClearML is unavailable.

## Operating Context

- Dashboard (SvelteKit, `:5173`) and API (`/api/v1/*`) in one full-stack app.
- Discord OAuth login (`/login`); access requires membership in the configured guild.
- Domain states, transitions, trust placement, and capabilities live in `src/lib/schemas/domain.ts`; every job mutation goes through `canTransition`.
- Routes: login + overview, workers, jobs (+ 6-step creation wizard), queues, integrations, settings, users, audit, playground.
- API: auth, overview, workers, jobs, attempts, queue, scheduling/simulate, config (+ rollback), reviews, integrations (+ test-connection), users, audit, nodes, enroll, node, outbox, uploads, health, Discord interactions/config/health and `discord/runs/{id}/replay`.
- ClearML owns real queues, scheduling and worker assignment. Ventero enqueues a reviewed task, tracks its ID and polls for results; it never offers jobs to nodes. Maritornes supervises ClearML Agent under local consent and resource limits.
- Worker discovery syncs ClearML workers into the local inventory idempotently, keeping local policy states (`PAUSED`/`DRAINING`/`QUARANTINED`/`PENDING_APPROVAL`).

## Capabilities and Constraints

Confirmed:

- Job lifecycle states and guarded transitions. A dry-run preview is advisory only; it cannot assign a worker.
- Worker inventory with trust profiles, lifecycle actions (pause, resume, drain, approve, quarantine) and explicit confirmation for changes.
- Versioned operational config in PostgreSQL with author and UTC time; rollback requires confirmation.
- Immutable audit log with correlation IDs and filters across actor, job, worker, type, severity, correlation.
- API Playground: contract-defined `/api/v1/**` paths only, no arbitrary URLs, sanitized curl, destructive-request confirmation.
- Fail-closed: Discord down ⇒ privileged operations denied; `X-Discord-User-ID` never authenticates. ClearML down or unconfigured ⇒ dispatch fails closed.
- PR execution runs (DEV-only, annex 01): a researcher types `/ventero run pr:<ref>` in an authorized channel; the admission policy resolves the PR against the channel's configured repository and approved profile, and either admits a single active run per `(project, repository, PR, SHA, profile, mode)` or blocks with a reason and no job. Admission, execution, notification, and dispatch are separate states, so a blocked or ambiguous run never reads as success. Progress and results are reported in a Discord thread and a public PR comment through a transactional outbox (`run_events` + `run_deliveries`); `status run:`, `cancel run:` and `rerun run:` are explicit, destructive ones behind a single-use confirmation button. Operators can replay failed deliveries with `POST /api/v1/discord/runs/{id}/replay`, which requires `config:write`, MFA TOTP and the same origin. Real ClearML dispatch stays off behind `VENTERO_RUNS_DISPATCH_ENABLED`.

## Brand Commitments

- Name: **Ventero** (product), `cervantes-compute` (internal platform name).
- Voice: operator English. Controls name the next state or exact action.
- Tone: a calm, focused operator console, not a generic admin shell.
- Visual system: the iOS 26 Liquid Glass contract — flat near-black canvas, neutral hairline glass surfaces, softened System Blue accent, rounded Figtree Variable + JetBrains Mono, rounded Phosphor-bold icons embedded as `currentColor` glyphs, semantic oklch state colors, `:root` dark with an `.light` iOS light mode, an SVG pot-mark favicon (`static/favicon.svg`) with 🍲 shown beside the rail and login titles, CSS `.nav-tip` tooltips, and a collapsed rail that pins its toggle at the footer.

## Evidence on Hand

- Live PostgreSQL-backed state (workers, jobs, dispatch intents, config revisions, audit).
- Vendored OpenAPI contract for `/api/v1/**`.
- Tests under `tests/`: 28 files / 135 tests — state machine, admission, manifests, RBAC, ClearML workers, PR runs and recovery (`run-parse`, `run-policy`, `runs-format`, `runs-service`, `runs-recovery-db`, `delivery-recovery`).
- `bun run check` clean; `bun run lint:types` clean; `bun run build` OK (adapter-node).
- Lab evidence (DEV only, not production): V-1187/V-1188 real chain through ClearML queue, Maritornes-supervised ClearML Agent, GPU CUDA and GitHub PR comment; signed Discord interaction exercised offline only.
- No customer quotes, screenshots-as-brand, or fabricated metrics. Do not invent them.

## Product Principles

1. Status is text plus color, never color alone.
2. Fail closed on missing prerequisites (Discord, ClearML, unconfigured queue) rather than degrading silently.
3. No fabricated metrics: every number on screen comes from live or seeded state.
4. Irreversible or fleet-wide actions require explicit confirmation that names the next state.
5. Empty states point to the next useful action.
6. Tokens and ids are shown in place; no `window.prompt` or hidden operator data.

## Accessibility & Inclusion

WCAG AA as the floor for this console: 4.5:1 body and meta text, visible focus, keyboard paths for navigation, job actions, and destructive confirmations, and status names that do not depend on color alone.
