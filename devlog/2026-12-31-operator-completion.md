# 2026-12-31 - Complete operator and explicit simulation

## Context

The UI rehaul was complete; the remaining work was closing the full operator
flow and MVP deliverables (docs, contracts, examples, CI, devlog, changelog)
without touching external networks or committing/pushing.

## Done

- Explicit `SIMULATION_MODE` (development only, rejected with
  `APP_ENV=production`) with deterministic backend
  `src/lib/server/simulation.ts` and pure helpers in `simulation-policy.ts`.
- `preflightDispatch`/`dispatchJob` choose ClearML or simulation; without
  ClearML and simulation they remain fail-closed (503).
- Cancel with `canTransition` and `releaseJobResources` on both PATCH and
  action routes; a worker returns to AVAILABLE only from BUSY (operator states
  take precedence).
- pg-boss reconciler in `hooks.server.ts` `init` with handlers for four queues
  and cleanup of expired reservations/attempts.
- `POST /api/v1/jobs` starts in `VALIDATING`; `validate` creates a review and
  moves to `PENDING_REVIEW`; approve/reject/clone/retry/dispatch are coherent.
- Manifest parsing fix with internal `admission_hash` (admin admission).
- New metrics route and job detail screen with SSE logs, attempts, timeline,
  metrics, and artifacts.
- Settings with real history/rollback; integrations test only configured
  ClearML; nodes certificate revocation; enroll without Svelte warning.
- Docs (`docs/`), ADRs, roadmap, threat model, limitations, guides, report;
  OpenAPI and JSON Schema contracts; examples; CI; updated README/CONTRIBUTING.

## Verification

- `bun run check`: 0 errors, 0 warnings (959 files).
- `bun run lint:types`: clean.
- `bun run test`: 9 files, 52 tests.
- `bun run build`: OK.
- Local API smoke with `SIMULATION_MODE=true SIMULATION_STEP_MS=200`:
  create -> validate -> approve -> simulation `COMPLETED` with 11 events,
  2 metrics, and 2 artifacts; `simulate_fail` -> `FAILED` and retry; cancel ->
  `CANCELLED`; config -> v1/v2/v3 rollback; production rejects simulation.
- Browser smoke of all 12 dashboard routes without errors; job detail renders
  tabs and actions.

## Pending / limits

See `docs/limitations.md`: in-memory sessions, real OAuth/GitHub/ClearML not
contacted, auto-admin when Discord credentials are missing, Playwright E2E
without a suite.
