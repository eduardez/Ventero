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
- API: auth, overview, workers, jobs, queue, scheduling/simulate, config (+ rollback), reviews, integrations (+ test-connection), users, audit, health.
- Jobs dispatch to ClearML tasks/queues; logs, events and artifacts come from REST adapters.

## Capabilities and Constraints

Confirmed:

- Job lifecycle states and guarded transitions; dry-run scheduling preview using the scheduler's own policy function.
- Worker inventory with trust profiles, lifecycle actions (pause, resume, drain, approve, quarantine) and explicit confirmation for changes.
- Versioned operational config in PostgreSQL with author and UTC time; rollback requires confirmation.
- Immutable audit log with correlation IDs and filters across actor, job, worker, type, severity, correlation.
- API Playground: contract-defined `/api/v1/**` paths only, no arbitrary URLs, sanitized curl, destructive-request confirmation.
- Fail-closed: Discord down ⇒ privileged operations denied; `X-Discord-User-ID` never authenticates. ClearML down or unconfigured ⇒ dispatch fails closed.

## Brand Commitments

- Name: **Ventero** (product), `cervantes-compute` (internal platform name).
- Voice: operator English. Controls name the next state or exact action.
- Tone: a calm, focused operator console, not a generic admin shell.
- Visual system: the iOS 26 Liquid Glass contract — dark system canvas, floating glass toolbars and frosted surfaces, softened System Blue accent, rounded Figtree + JetBrains Mono, rounded Phosphor-bold icons, semantic oklch state colors, purposeful motion.

## Evidence on Hand

- Live PostgreSQL-backed state (workers, jobs, reservations, config revisions, audit).
- Vendored OpenAPI contract for `/api/v1/**`.
- Tests under `tests/`: scheduler policy, state machine, placement, manifests, RBAC.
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
