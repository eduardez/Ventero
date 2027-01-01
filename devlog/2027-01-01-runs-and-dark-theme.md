# 2027-01-01 - PR runs, ClearML worker discovery, dark theme and full docs refresh

## Context

Documentation was behind the code: a parallel session shipped the PR-runs
vertical slice (migrations 0005/0006, `src/lib/server/runs/`,
`src/lib/server/github/client.ts`, replay route) and ClearML worker discovery,
while root English docs and `docs/*.md` still described the pre-runs system and
the old Inter/Sora typography. No commit, push, deploy, Helm, real ClearML,
Discord or GitHub contact, and no changes to `drizzle/meta/` snapshots.

## Done

- Docs refresh (Spanish under `docs/`, English at root):
  - `docs/decisions/0001-postgres-fuente-de-verdad.md`: runs tables +
    `run_display_seq` added to the PostgreSQL-truth inventory; dispatch intents
    persisted before ClearML for `attempt_marker` reconciliation.
  - `docs/decisions/0003-rbac-mfa-admin.md`: replay route requires
    `config:write` + MFA TOTP + same origin, never starts compute.
  - `docs/decisions/0004-discord-integracion-dev.md`: annex 01 commands, single
    active run per PR, dispatch behind `VENTERO_RUNS_DISPATCH_ENABLED`, no
    GitHub egress in the chart.
  - `docs/architecture.md`: component diagram gains runs service/worker, GitHub
    App client and ClearML worker discovery; new "Datos" table list; job state
    diagram gains `WAITING_FOR_RESOURCES → TIMED_OUT` and `STARTING →
    CANCELLING`.
  - `docs/roadmap.md`: PR runs (`run pr:`) and ClearML worker discovery marked
    done; GitHub App item moved to done (DEV only); worker discovery in
    production still pending backoff/chart wiring.
  - `docs/limitations.md`: worker discovery implemented (metrics still
    ClearML-dependent, no production backoff); runs DEV-blocked, chart injects
    no `GITHUB_*`/`VENTERO_RUNS_DISPATCH_ENABLED`, replay needs MFA.
  - `docs/deployment-guide.md`: new env rows (`GITHUB_APP_ID`,
    `GITHUB_APP_PRIVATE_KEY_PATH`, `GITHUB_APP_INSTALLATION_ID`,
    `GITHUB_API_HOST`, `GITHUB_WEBHOOK_SECRET`,
    `VENTERO_RUNS_DISPATCH_ENABLED`) and a "Worker de runs" section
    (`runLoopOnce()`, `run_deliveries` lease/retry, `ventero.runs`, replay).
  - `docs/dev-guide.md`: "Runs de PR (DEV)" section — `runs.projects` /
    `runs.profiles` config keys, code map, dispatch off by default, test
    commands.
  - `docs/report-mvp.md`: runs feature, worker discovery and state-machine
    additions in the delivered scope; fresh check/test numbers.
  - `docs/agents.md`: pointer to `src/lib/server/runs/`,
    `docs/discord/github-clearml.md` and the worker-discovery modules.
  - `README.md`, `PRODUCT.md`, `CHANGELOG.md`: PR-runs feature, worker
    discovery, routes/tables, design-system facts (Figtree Variable, flat
    neutral dark + `.light`, Phosphor-bold icons, SVG pot-mark favicon, CSS
    `.nav-tip` tooltips), and the stale Inter/Sora claim corrected.
- Verified `docs/discord/README.md` already indexes `github-clearml.md` and
  `docs/discord/PDR.md` already carries annex 01; no rewrite needed there.
- Code untouched this session (`git diff` limited to docs and this devlog).

## Verification

- `bun run check`: 999 files, 0 errors, 0 warnings.
- `bun run lint:types`: `tsc --noEmit` clean.
- `bun run test`: 24 files / 109 tests passed (runs suites included; the
  previously failing `tests/runs-service.test.ts` passes now). One later
  full-suite repeat flaked on `tests/node-db-flow.test.ts` (live Postgres test,
  "node enrollment lifecycle against test DB"); it passes when run alone
  (`bun run test tests/node-db-flow.test.ts` → 1 file / 1 test). Pre-existing
  flake, not caused by this docs change.
- `bun run build`: OK (`adapter-node`).
- Cross-check script: every table, env var and API route named in the updated
  docs exists in `src/lib/db/schema.ts`, `src/`/`.env.example`, and
  `src/routes/api/v1/`.
- Spot-read: no remaining `Inter`, `Sora`, `@lucide` or
  worker-discovery-pending claims in the updated docs.
