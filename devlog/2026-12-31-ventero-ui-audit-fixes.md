# 2026-12-31 - Ventero audit and mobile navigation fixes

## Context

Closing the UI/mobile navigation review findings and the two
admission/reconciliation contracts found in the Ventero audit. No commit, push,
deploy, Helm, real ClearML, or infrastructure changes.

## Done

- `POST /api/v1/jobs`: `commit_sha` accepts up to 200 characters, is trimmed
  with `trim()`, and rejects empty or whitespace-only input with 422
  `commit_sha must not be empty`. When omitted, `admitJob` keeps the fallback
  `ref` -> `main` (`input.commit_sha?.trim() || input.ref?.trim() || 'main'`).
- ClearML reconciliation: `listClearMlSyncCandidates()` joins `clearml_sync`,
  `job_attempts`, and `jobs`; it returns only non-`terminal` rows, non-`FINISHED`
  attempts, and jobs in `QUEUED`/`STARTING`/`RUNNING`/`CANCELLING`. Previous
  attempt rows remain in `clearml_sync` for audit. Current attempt progress uses
  `job_attempts.id`, not `external_id`. Removed unused helper
  `isCurrentClearmlAttempt()` and its test; added test
  `lists only ClearML sync rows for the open attempt` in
  `tests/admission-db.test.ts` (skipped when no test Postgres is reachable).
- Mobile navigation: fixed bottom bar `z-40` (below `Dialog` `z-50`) with
  `Menu`, `Submenu`, `Home`, `Settings`, and `Theme`. Module and submenu rails
  use horizontally scrolling chips, edge fades, and
  `aria-expanded`/`aria-controls`; they close on Escape, outside pointerdown, or
  route change. `rounded-floating` = 16 px. `/settings` activates Settings only
  (not Administration); `/overview` activates Home and no module
  (`activeModule` stays undefined); desktop (`md`) hides mobile navigation.
  Removed the duplicate `floating` key from `tailwind.config.ts`.
- `docs/report-mvp.md`: `bun run check` count updated from 970 to 973 files.

## Verification

- `bun run check`: 973 files, 0 errors, 0 warnings.
- `bun run lint:types`: `tsc --noEmit` OK.
- `bun run test`: 11 files / 59 tests OK.
- `bun run build`: OK (`adapter-node`).
- Browser at 390x844: module/submenu rails visible, `/settings` activates
  Settings only (Administration inactive), no horizontal overflow, desktop
  hides mobile nav, nav at `z-index` 40 and `Dialog` overlay at `z-50`.

## Pending / limits

No commit/push/deploy. Physical validation on Israfel, real ClearML, and
Cloudflare/Helm/Terraform remain pending; see `docs/limitations.md`.
