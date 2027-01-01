---
name: ventero-testing
description: Testing conventions for Ventero (Vitest in tests/). Use when writing, editing, renaming, or fixing tests; when a test fails; when changing domain, scheduler, admission, nodes, simulation, RBAC, or contracts; or when deciding what to assert and which command to run.
---

# Ventero testing

One harness: Vitest in `tests/`. No external network, no real credentials, and
no contact with real ClearML/Discord/GitHub.

## Commands

```bash
bun run test                 # full Vitest
bun run check                # svelte-check; required after editing .svelte
bun run lint:types           # tsc --noEmit
bun run build                # production build when relevant
```

To iterate on one file: `bun run test tests/<file>.test.ts` or the matching
Vitest filter. Do not run the full suite if one file covers the change, unless
the change crosses contracts.

## Where each test goes

- `tests/domain-logic.test.ts`: state machine, trust placement, manifest, RBAC.
- `tests/scheduler.test.ts`: scheduler policy and related transitions.
- `tests/admission*.test.ts`: admission, MFA/TOTP, CSRF/Origin, idempotency.
- `tests/attempt-claim.test.ts`, `tests/lease-heartbeat-db.test.ts`,
  `tests/node-db-flow.test.ts`, `tests/telemetry-db.test.ts`: PostgreSQL flows.
- `tests/jobs-api.test.ts`: invokes route modules with constructed
  `RequestEvent`s, without a real HTTP server.
- `tests/node-auth.test.ts`, `tests/simulation.test.ts`: mTLS auth and
  simulation.
- New tests go in `tests/<area>.test.ts` next to the contract they cover; do not
  create a second harness or global network mocks.

## PostgreSQL tests

- use `DATABASE_URL` (or the local default) and `Client` from `pg` with a short
  `connectionTimeoutMillis`;
- when the database is unavailable, `beforeAll` marks `ready = false` and each
  test returns cleanly; do not fail on a missing network;
- clean only their own rows; do not assume an empty database or delete other
  data;
- do not run them against a real production database or with real credentials.

## What to assert

- Observable contracts: behavior, limits, invariants, transitions, precedence,
  real errors, and status codes.
- Never assert plumbing, mock echoes, field copies, or source text. A test is
  worth keeping only if a plausible bug would make it fail.
- Security/threat-model scenarios stay in the suite; never skip them without a
  note in `docs/report-mvp.md`.
- Expected coverage: 90% domain/policy, 80% global; do not manipulate coverage.

## UI verification

- After any `.svelte`: clean `bun run check`. Unclosed tags, extra `{/if}`,
  truncated queues, or `<svelte:window>` inside `{#if}` surface as a Vite
  overlay or 500, not as a Vitest failure.
- If the change is visible, test the route in a browser (desktop and mobile) and
  compare against `DESIGN.md`.
- Playwright is already in `devDependencies` and the `test:e2e` /
  `test:e2e:headed` scripts exist, but the repo has no e2e specs or
  `playwright.config`; do not add a new suite without being asked.

## Boundaries

Do not import PGlite, Go tests, UC gates, or gotoi scripts. Ventero tests with
Vitest and, when a database is available, with a real PostgreSQL test instance.
Playwright is reserved for e2e specs requested explicitly.
