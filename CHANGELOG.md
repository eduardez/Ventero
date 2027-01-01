# Changelog - Ventero (cervantes-compute)

Format: one entry per relevant change. Operational details live in `docs/` and
`devlog/`.

## [Unreleased]

### Audit fixes and mobile navigation (31/12/2026)
- `POST /api/v1/jobs`: `commit_sha` is normalized with `trim()`; empty or
  whitespace-only input returns 422 `commit_sha must not be empty`. Omitting it
  keeps the fallback to `ref`/`main`. `src/lib/server/jobs/admission.ts` uses
  `input.commit_sha?.trim() || input.ref?.trim() || 'main'`.
- ClearML reconciliation: `listClearMlSyncCandidates()` joins `job_attempts`
  and `jobs`, discards `terminal` rows and jobs outside
  `QUEUED`/`STARTING`/`RUNNING`/`CANCELLING`; only the job's open attempt can
  move states. Previous attempt rows remain for audit, and attempt updates use
  `job_attempts.id`. Test `lists only ClearML sync rows for the open attempt` in
  `tests/admission-db.test.ts`; removed unused helper
  `isCurrentClearmlAttempt()` and its test.
- Mobile navigation: fixed bottom bar with `Menu`, `Submenu`, `Home`,
  `Settings`, and `Theme`; module and submenu rails use horizontally scrolling
  chips, edge fades, `aria-expanded`/`aria-controls`, closing on Escape,
  outside pointerdown, and route changes. `z-40` keeps `Dialog` (`z-50`) above;
  `rounded-floating` (16px); `/settings` activates Settings only (without
  marking Administration); `/overview` activates Home and no module
  (`activeModule` stays undefined); desktop hides the mobile nav. Removed the
  duplicate `floating` key from `tailwind.config.ts`.
- `docs/report-mvp.md`: `bun run check` file count updated to 973 files.
- Verification: `bun run check` 973 files / 0 errors / 0 warnings;
  `bun run lint:types` OK; `bun run test` 11 files / 59 tests; `bun run build`
  OK. Browser 390x844: module/submenu rails visible, `/settings` activates
  Settings only (Administration inactive), no horizontal overflow, desktop
  hides mobile nav, nav at `z-index` 40 and `Dialog` overlay at `z-50`.

### Maritornes PR06/PR07 - attempt, telemetry, and finish contracts (audit)

- `start` confirms the offer (`CONFIRMED`); the first `lease` moves to
  `RUNNING` and returns `{continue, want_cancel, want_checkpoint}`;
  `want_cancel` marks the job `CANCELLING`.
- A missing heartbeat for 120 s in `reconcileOnce`: worker `OFFLINE`, offers
  `EXPIRED`, reservations released, started attempts `UNCERTAIN` (never free).
- Telemetry with strict batch (`{batch,stream}`, 100 events / 64 KiB),
  contiguous ACK per stream, and 409 when the same `(attempt,stream,seq)`
  differs.
- Artifacts with an HMAC-SHA256 upload grant (15 min, signed PUT) and
  registration in `artifact_references`; `finish` FINISHED requires exit code
  0, `summary`, and `hashes` matching registered artifacts.
- Unified outbox as `clearml_export` with `payload.kind`
  (`metric`/`artifact`/`attempt_finished`); exporter keeps legacy rows.
- OpenAPI expanded (33 -> 45 routes) with mTLS schema `nodeCert`.
- Verified: `bun run check` 0 errors/0 warnings (973 files),
  `bun run lint:types` clean, `bun run test` 11 files / 59 tests (includes
  `tests/lease-heartbeat-db.test.ts` and `tests/telemetry-db.test.ts`).

### Complete operator and explicit simulation backend
- `SIMULATION_MODE=true` (development only; `APP_ENV=production` rejects it):
  deterministic dispatch `QUEUED -> STARTING -> RUNNING -> COMPLETED/FAILED/TIMED_OUT`
  with events, logs, `metric_events`, downloadable artifacts, and `outbox`.
  ClearML remains fail-closed (503) when simulation is disabled.
- pg-boss reconciler registered from `hooks.server.ts` (`init`) with handlers
  for `ventero.worker-discovery`, `ventero.scheduling`, `ventero.reconciliation`,
  `ventero.notification`, and `ventero.outbox`; releases expired reservations,
  expires open attempts with an expired lease, resumes simulations, and queries
  ClearML (`tasks.get_by_id`) to advance open ClearML jobs through the state
  machine (`QUEUED -> STARTING -> RUNNING -> COMPLETED/FAILED`). Dispatched
  ClearML attempts have no local lease; their progress depends on that polling.
  `VENTERO_DISABLE_SCHEDULER=1` disables it in tests/CI.
- Coherent creation flow: `POST /api/v1/jobs` starts in `VALIDATING`; `validate`
  moves it to `PENDING_REVIEW` and creates the review; approve/reject/clone/retry/dispatch
  respect the state machine.
- `POST /api/v1/jobs/[id]/cancel` releases reservations and open attempts.
- New route `GET /api/v1/jobs/[id]/metrics`.
- Job detail UI: fetch `/api/v1/jobs/[id]`, JSON logs `{lines}` + SSE with named
  events `log`/`done`/`error`, attempt tabs, timeline, metrics, and artifacts;
  validate/approve/reject/dispatch/retry/cancel/clone actions.
- Settings: real history per key (`GET /api/v1/config/[key]`), rollback with
  confirmation targeting the selected revision, and critical keys saved only
  with `confirm: true`.
- Integrations: only configured ClearML allows a connection test; the rest stay
  disabled with a visible state.
- Nodes: certificate revocation button; `schedulable` reflects only state
  `AVAILABLE`.
- Docs: architecture, ADRs, roadmap, threat model, limitations, guides, and MVP
  report in `docs/`; OpenAPI/JSON Schema contracts; examples; CI workflow.

### UI rehaul
- Visual system with tokens in `src/app.css` (Inter/Sora/JetBrains Mono,
  light/dark/system modes), floating rail + contextual sidebar + mobile bottom
  nav.
- Restyled primitives and updated all dashboard pages.
- `/playground` fixed (SSR-safe) and development auto-admin when Discord is not
  configured.
