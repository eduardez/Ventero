---
name: ventero-reliability
description: Reliability invariants, fail-closed security, PostgreSQL persistence, and job/worker lifecycle in Ventero. Use when editing services in src/lib/server/, routes in src/routes/api/v1/, Drizzle schema or migrations, scheduler, outbox, nodes, auth/RBAC, or state transitions.
---

# Ventero reliability

Ventero is a fail-closed operator console over PostgreSQL and ClearML. The
biggest risk is silent failure: presenting a failure as success, skipping a
transition, authenticating from a header, or mutating state outside the service
that records the event. Read `docs/architecture.md`, `PRODUCT.md`, and
`src/lib/schemas/domain.ts`.

## Hard rules

1. **PostgreSQL is the source of truth** for jobs, reservations, operational
   config, and audit. ClearML is the execution backend; do not keep business
   state only in ClearML or memory.
2. **Job transitions**: every mutation goes through
   `transitionJob`/`canTransition` (`src/lib/schemas/domain.ts`,
   `src/lib/server/jobs/service.ts`). Do not update `jobs.state` with SQL or ad
   hoc logic. Invalid transitions are rejected; do not force them.
3. **Trust placement and capabilities**: use `canPlace`, `canTransitionWorker`,
   `ROLE_CAPABILITIES`, and existing auth/RBAC helpers. Do not duplicate
   permission or state tables in components.
4. **Fail-closed**: Discord down means privileged operations are denied;
   `X-Discord-User-ID` never authenticates. ClearML down or unconfigured means
   dispatch fails closed without marking the job as queued. Do not turn critical
   gate errors into `continue` or optimistic state.
5. **Auth and session**: `resolveSession`/`requireCapability` are the gate; no
   cookie means 401. A missing or suspended session is invalidated and its
   cookie cleared; do not add bypass paths. MFA/CSRF/Origin/Idempotency-Key are
   validated on the route, not only in the UI.
6. **No ad hoc SQL in routes**: `+server.ts` routes and services use helpers in
   `src/lib/server/` (`jobs`, `scheduler`, `attempts`, `nodes`, `outbox`,
   `auth`); do not add direct queries to a handler. If a domain operation is
   missing, create or extend the service; do not copy SQL into the route.
7. **Migrations**: edit `src/lib/db/schema.ts`, generate with
   `make db:generate` (`drizzle-kit generate`), and apply with
   `make db:migrate`; do not edit `drizzle/meta/*` by hand or use
   `drizzle-kit push` against a real database. Every new table/column needs a
   migration and updated types.
8. **Contracts**: when endpoints or the manifest change, update
   `contracts/openapi/openapi.json` and
   `contracts/schemas/cervantes-manifest-v1.json` in the same change.
   `X-Discord-User-ID` is never authentication.
9. **mTLS nodes**: validate certificate, revocation, and enrollment before
   mutating; `UNCERTAIN` is a real state and never collapses silently to
   `AVAILABLE`.
10. **Outbox and telemetry**: do not drop audit/outbox events on transient
    errors, and do not mark success when persistence is missing. Record
    `job_event`/audit in the same transaction as the transition when the
    service already does so.

## Change checklist

- [ ] Does the state mutation go through `canTransition`/`transitionJob` or the
      equivalent service?
- [ ] Does a Discord/ClearML/DB failure deny or stay retryable, never a false
      success?
- [ ] Does the route authorize with `resolveSession`/`requireCapability` and
      ownership before mutating?
- [ ] Does the schema change have a Drizzle migration and avoid hand-edited
      snapshots?
- [ ] Was the OpenAPI/JSON Schema contract updated when the surface changed?
- [ ] Is there a regression test for the new edge that passes without external
      network?

## Verification

- `bun run lint:types` and `bun run test`; `bun run check` if `.svelte` changed.
- DB integration tests detect PostgreSQL availability and skip cleanly when no
  database is available; do not force them against a real database without
  authorization.
- Do not contact real ClearML/Discord/GitHub, apply Helm, or run `docker push`.

## Boundaries

Do not copy gotoi's in-memory ledger, flush, plan HMAC, Go agent coordinator, or
use-case catalog. Ventero's sources of truth are
`src/lib/schemas/domain.ts`, `src/lib/server/`, and `contracts/`.
