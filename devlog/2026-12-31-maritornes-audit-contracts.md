# 2026-12-31 - PR06/PR07 Maritornes: audit and contract closure

- `startAttempt` leaves the attempt in `CONFIRMED`; the first `leaseAttempt`
  moves it to `RUNNING` and returns server intents. Cancelling marks the job
  `CANCELLING`.
- `reconcileOnce` sweeps workers with heartbeat >120 s: `OFFLINE`; their offers
  expire with reservations released, and their started attempts stay
  `UNCERTAIN`.
- `telemetry.ts` accepts the plan batch with strict fields, returns a contiguous
  `ack_seq`, and rejects with 409 a same `(attempt,stream,seq)` with different
  content. Single outbox `clearml_export` with `payload.kind`.
- Artifact uploads use a signed grant (`uploads.ts`): size, SHA-256, and attempt
  ownership; the file lands under `ARTIFACT_DIR` and is recorded.
- `finishAttempt` does not close as FINISHED without `exit_code=0`, `summary`,
  and `hashes` matching registered artifacts (422 otherwise).
- Verification: `bun run check`, `bun run lint:types`, `bun run test`
  (11 files / 59 tests), including `lease-heartbeat-db.test.ts` and
  `telemetry-db.test.ts`. No real ClearML or physical acceptance on Israfel.
