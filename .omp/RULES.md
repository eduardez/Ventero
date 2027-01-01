# Hard rules — ventero (inherited by subagents)

- No external effects: never contact real ClearML/Discord/GitHub, never apply Helm, never `docker push`, never run real training jobs. Tests pass with network blocked.
- No `git add/commit/push`, no branch switching, no worktree changes.
- PostgreSQL is source of truth; ClearML is execution backend only.
- Every job mutation goes through `transitionJob`/`canTransition` in `src/lib/schemas/domain.ts`. No ad hoc SQL in routes; use `src/lib/server/` helpers.
- Fail-closed: no session -> 401, no capability -> 403, ClearML down/unconfigured in real mode -> 503 without moving job to `QUEUED`. `X-Discord-User-ID` never authenticates.
- No state deception: a failed ClearML/Discord/privileged operation never becomes success or queued.
- Existing ClearML is off-limits; NetworkPolicies changes are docs only.
- Migrations: edit `src/lib/db/schema.ts`, `make db:generate`, `make db:migrate`; never hand-edit `drizzle/meta/` snapshots.
- Reuse `src/lib/components/ui/*`, `aspa/*`, `geist/*` primitives; no second CSS/control system; follow `DESIGN.md`.
- Language: code/comments/UI/skills English; `docs/` Spanish; replies to the user English.
- Report only checks actually run, with real output.
