# Changelog - Ventero (cervantes-compute)

Format: one entry per relevant change. Operational details live in `docs/` and
`devlog/`.

## [0.1.0] - 2027-01-02

First release: RFC 9421 node authentication (ECDSA P-256, atomic nonces),
separated node/GPU identity with reconciliation and dry-run audit, Helm chart
with migration hooks and example values, PR-driven ClearML dispatch, admin
allowlist `VENTERO_ADMIN_DISCORD_IDS`, researcher-declarative queue selection
(`.ventero/queue.yaml`, `/ventero queues`), WebUI Integrations with
versioned/audited/encrypted PostgreSQL config, training-log delivery to
Discord threads and GitHub run comments, and the `node-e2e` CI suite.

## [Unreleased]

### CI/CD, release pipeline and supply chain (02/01/2027)
- CI hardened: GitHub Actions pinned by commit SHA, `gitleaks` secret scan with
  an in-repo allowlist (`.gitleaks.toml`), `bun audit --audit-level=high`,
  `helm lint`/`helm template` via existing Makefile targets, and Conventional
  Commits enforced on PR titles. `.github/dependabot.yml` covers Bun and
  GitHub Actions.
- Release pipeline (owner-operated, no external release service): manual SemVer
  tags `vX.Y.Z`; `scripts/release-prepare.mjs` derives the next version from
  Conventional Commits, bumps `package.json` and Helm `Chart.yaml`
  `version`/`appVersion`, writes the CHANGELOG section, and creates the
  annotated tag. A `workflow_dispatch` workflow opens the bump PR; merging and
  pushing the tag remain owner actions.
- `release.yml` runs on `v*` tags only: checks, GHCR image
  (`ghcr.io/eduardez/cervantes-compute:<tag>` and `:sha-<short>`), SBOM
  (SPDX JSON), build provenance attestation, and a GitHub Release with the
  CHANGELOG notes + SBOM + `digest.txt`. Tag suffixes `-rc`/`-beta` mark
  prereleases. No workflow deploys: no kubectl/helm apply anywhere.

### PR runs vertical slice, ClearML worker discovery, flat dark theme (01/01/2027)
- Migrations `0005`/`0006`: `run_artifacts`, `runs`, `run_events`,
  `run_deliveries`, `run_dispatch_intents` and the `run_display_seq` sequence
  (display IDs `V-1042`+). One admitted active run per PR via the unique
  `runs.active_key`.
- PR runs: `src/lib/server/runs/{config,delivery,format,identity,parse,policy,service,store,types,worker}.ts`
  and the GitHub App client `src/lib/server/github/client.ts`. `/ventero run
  pr:<ref>`, `status run:<id>`, `cancel run:<id>`, `rerun run:<id>`;
  admission/execution/notification/dispatch as separate states. Dispatch
  persists `run_dispatch_intents` before ClearML so lost responses reconcile by
  `attempt_marker`. `runLoopOnce()` drains `run_deliveries` under lease; pg-boss
  queue `ventero.runs`; scheduler calls it each cycle.
- New route `POST /api/v1/discord/runs/{id}/replay` (`config:write` + MFA TOTP +
  same-origin): requeues failed deliveries, releases `AMBIGUOUS` dispatch holds,
  never starts compute.
- State machine: `WAITING_FOR_RESOURCES → TIMED_OUT` and `STARTING → CANCELLING`
  added to `JOB_TRANSITIONS` (`src/lib/schemas/domain.ts`).
- ClearML worker discovery: `syncClearmlWorkers()` in
  `src/lib/server/workers/inventory.ts` plus `listWorkers`/`getWorker` in
  `src/lib/server/clearml/workers.ts`; idempotent upsert that keeps local policy
  states (`PAUSED`/`DRAINING`/`QUARANTINED`/`PENDING_APPROVAL`); pg-boss handler
  `ventero.worker-discovery`.
- New tests: `tests/run-parse.test.ts`, `tests/run-policy.test.ts`,
  `tests/runs-format.test.ts`, `tests/runs-service.test.ts`,
  `tests/clearml-workers.test.ts`, `tests/clearml-cancel-mapping.test.ts`.
- UI: fonts are Figtree Variable + JetBrains Mono (not Inter/Sora); Phosphor
  Bold-derived `Icon` glyphs on a 256 viewBox filled with `currentColor`; flat
  neutral dark palette in `src/app.css` with `:root` dark and `html.light` iOS
  light; SVG pot-mark favicon; CSS `.nav-tip` tooltips; collapsed rail pins its
  toggle at the footer.
- Docs refresh: ADRs 0001/0003/0004, architecture, roadmap, limitations,
  deployment guide, dev guide, MVP report, agents guide, README, PRODUCT, and
  `devlog/2027-01-01-runs-and-dark-theme.md`.
- Verified after the doc pass: `bun run check` 999 files / 0 errors / 0 warnings;
  `bun run lint:types` clean; `bun run test` 24 files / 109 tests; `bun run
  build` OK (adapter-node).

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
- Visual system with tokens in `src/app.css` (Figtree Variable/JetBrains Mono,
  light/dark/system modes), floating rail + contextual sidebar + mobile bottom
  nav.
- Restyled primitives and updated all dashboard pages.
- `/playground` fixed (SSR-safe) and development auto-admin when Discord is not
  configured.
