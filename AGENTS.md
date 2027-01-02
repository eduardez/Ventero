# AGENTS.md - Ventero (cervantes-compute)

Conventions for agents working in this repository.

Required reading before touching code: `PRODUCT.md`, `DESIGN.md`,
`docs/architecture.md`, and `CONTRIBUTING.md`. Operational truth lives in
`PRODUCT.md`; the visual contract lives in `DESIGN.md`; architecture and
layering rules live in `docs/architecture.md`.

## Languages

- Code, identifiers, error messages, comments, UI strings: **English**.
- Repository documentation outside `docs/` (`README.md`, `AGENTS.md`,
  `CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`, `devlog/`, `examples/`,
  skills): **English**.
- Documentation under `docs/`: **Spanish**.
- Agent replies to the user: **English**, even when the user writes Spanish or
  another language.

## Hard rules

1. **No external effects**: do not contact real ClearML/Discord/GitHub, do not
   apply Helm, do not run `docker push`, and do not run real training jobs. The
   suite must pass with external network access blocked.
2. **No commit/push** without explicit authorization from the owner.
3. **Existing ClearML is off-limits**: integrate through its SDK/API; changes
   to NetworkPolicies in the `clearml` namespace are documented only, never
   applied.
4. PostgreSQL is the source of truth (jobs, reservations, operational config,
   audit). ClearML is the execution backend, not the source of truth.
5. Fail-closed: when Discord is down, privileged operations are denied.
   `X-Discord-User-ID` never authenticates anyone.
6. When ClearML is down or unconfigured, dispatch fails closed without marking
   the job as queued.
7. **One source per contract**: states, transitions, trust placement, and
   capabilities live in `src/lib/schemas/domain.ts`; every job mutation goes
   through `canTransition` via `transitionJob`.
8. **No ad hoc SQL in routes**: routes and services use the helpers in
   `src/lib/server/`; do not add direct queries to `+server.ts`.
9. **Migrations**: edit `src/lib/db/schema.ts`, generate with
   `make db:generate`, and apply with `make db:migrate`; do not edit
   `drizzle/meta/` snapshots by hand.
10. **No state deception**: a ClearML, Discord, or privileged-operation failure
    must never become success, queued, or availability. Do not catch and
    continue past critical gates.

## Backend (TypeScript / SvelteKit)

- Full-stack: API in `src/routes/api/v1/`, services in `src/lib/server/`.
- `src/lib/schemas/domain.ts` is the only source of states, transitions, trust
  placement, and capabilities; every job mutation goes through `canTransition`
  (via `transitionJob`).
- Checks: `bun run check`, `bun run lint:types`, `bun run test`.
- Drizzle: schema `src/lib/db/schema.ts`, migrations in `drizzle/`
  (`make db:generate`, `make db:migrate`). Do not seed sample data.
- RBAC fail-closed: `resolveSession`/`requireCapability`; no cookie -> 401.
  `X-Discord-User-ID` never authenticates. Lifecycle:
  `src/routes/api/v1/jobs/[id]/[action]/+server.ts`.
- Versioned contracts: when API or manifest behavior changes, update
  `contracts/openapi/openapi.json` and
  `contracts/schemas/cervantes-manifest-v1.json` in the same change.
- Domain mutations outside routes: use existing services (`transitionJob`,
  node/attempt/outbox services); do not build a second write path or parallel
  store.

## Frontend (SvelteKit)

- Bun + Svelte 5 + strict TS + Tailwind + TanStack Query.
- Pages live in `src/routes/(dashboard)/`; UI strings are in English.
- Visual and product contract: `DESIGN.md` and `PRODUCT.md`. Navigation IA
  lives in `src/lib/nav.ts` (`NAV_GROUPS`); when adding a route, update
  `nav.ts` and the shell in the same change.
- Primitives first: reuse `src/lib/components/ui/*` (Button, Input, Select,
  Dialog, Card, Badge, Table, Tabs, Toast, Empty, Stat, StatusPill, Icon),
  `src/lib/components/aspa/*` (PageHeader, LayoutShell, Sidebar, MobileNav),
  and `src/lib/components/geist/*` before writing new markup or CSS. Do not add
  a second `.btn`/`.field` system or parallel native controls when an existing
  primitive covers the interaction.
- New components: Svelte 5 runes (`$props`, `$state`, `$derived`); `cn()` is a
  function from `src/lib/utils.ts`, never a Tailwind class; expose typed props
  and let the page compose primitives.
- Shell and layout: `LayoutShell` already includes the skip link, desktop rail,
  `MobileNav` fixed below `md`, and `ToastViewport`; do not duplicate the shell
  or add another `overflow-hidden` to content. Page headers use `PageHeader`;
  do not restyle `.page-header` per route or add description paragraphs below
  the title.
- Recurring traps: scrollable columns/panels use
  `min-h-0 min-w-0 flex-1 overflow-auto`; `overflow-hidden` is for chrome only;
  tables, `<pre>`, and long markdown live inside `overflow-x-auto`; do not nest
  cards; respect `DESIGN.md` densities (control 6px, card 12px, floating 16px);
  do not use `max-h-*` plus `overflow-hidden` to clip mobile detail; in flex
  shells, put the compositor/input at the end with `shrink-0`.
- Mobile: `MobileNav` targets are at least 44px and respect
  `env(safe-area-inset-bottom)`; do not add `autofocus` to searches or cause a
  desktop-shell flash before mobile hydration.
- Svelte specifics: `<svelte:window>`, `<svelte:head>`, and `<svelte:body>` stay
  at the top level, never inside `{#if}`/`{#each}` or an element; balance tags
  and blocks before saving.
- Motion: every authored transition or animation includes
  `motion-reduce:transition-none` or a `prefers-reduced-motion: reduce` path.
  Use `--ease-enter` / `--ease-exit` and the durations in `DESIGN.md`; do not
  add page-load choreography.
- Data: pages use `api()` from `src/lib/api.ts` and TanStack Query; do not
  invent metrics or fetch outside the shared client.
- Accessibility: WCAG AA is the floor; visible focus, full keyboard access,
  status always as text plus color, recoverable errors, and empty states with a
  next action. Do not use emoji in navigation or control names.

## Tests and verification

- Vitest in `tests/`; no external network or real credentials. Integration
  tests that need PostgreSQL detect an unavailable database and skip cleanly;
  do not turn them into network failures.
- After touching `.svelte`: `bun run check` must be clean (unclosed tags, extra
  `{/if}`, truncated queues, or nested `<svelte:window>` show up as a Vite
  overlay or 500, not as a Vitest failure).
- Standard repository checks: `bun run check`, `bun run lint:types`,
  `bun run test`; for a production build, `bun run build`.
- `make db:generate` / `make db:migrate` for the database
  cycle; do not apply schema changes to a real database without authorization.
- Tests: behavior, limits, invariants, transitions, precedence, and real
  errors. No plumbing asserts, mock echoes, or source-text checks.
- Expected coverage: 90% domain/policy, 80% global; do not manipulate coverage.
  Threat-model scenarios stay in the suite; never skip them without a note in
  `docs/report-mvp.md`.
- UI: when a visible surface changes, verify the `DESIGN.md` contract and test
  the route in a browser when the environment allows it; at minimum run
  `bun run check` after editing `.svelte`.

## File headers

Authored files use a leading comment with path, purpose, and backlinks
(`File:`, `Purpose:`, `Backlinks:`, `Last:`); update `Last:` when the role or
behavior changes. Do not invent a second banner format. `drizzle/`,
`node_modules/`, `.svelte-kit/`, `build/`, and lockfiles do not get headers.

## Agent skills and orchestration

- Project skills live under `.agents/skills/` (canonical) with symlinks in
  `.claude/skills/` and versions pinned in `skills-lock.json`; repo-local skills
  (`ventero-reliability`, `ventero-testing`, `ventero-ui`) are unchanged.
  Installed: `verification-before-completion`, `iterate-until-verified`,
  `domain-modeling`, `codebase-design`, `writing-for-agents`, `tdd`, `vite`,
  `vitest`, `typescript-advanced-types`, `web-design-guidelines`,
  `svelte-code-writer`, `svelte-core-bestpractices`,
  `writing-clearly-and-concisely`.
- Project agents: `.omp/agents/ventero-planner.md` (read-only plan),
  `ventero-implementer.md` (scoped edits, narrow checks), `ventero-reviewer.md`
  (read-only diff review). Inherited hard rules: `.omp/RULES.md`.
- Flow: planner -> implementer -> independent reviewer -> main agent owns
  integration and the final repo check. Agents never commit, push, or trigger
  external effects.
- Workflow detail, skill usage, and verification commands: `docs/agents.md`.

## GitHub Projects and Issues (source of truth)

- **GitHub is the operational source of truth** for tasks, PRDs, status,
  priorities, implementation evidence, and acceptance. Do not keep a parallel
  backlog in Notion or in prose; Notion holds context, decisions, and links.
- Project: https://github.com/users/eduardez/projects/5 (Ventero Roadmap),
  linked to `eduardez/Ventero`. PRD: Issue `#1`. Backlog: Issues `#2`–`#16`.
- Before creating an issue, project item, or PRD, check existing issues,
  projects, and `main` for duplicates. Reuse or update the existing item.
- Each implementable task is an issue in this repository linked to the project,
  with PRD/scope, dependencies, gate, priority, and acceptance criteria. PRs
  must link their issue; commits reference it.
- When taking a task: check it is unassigned and not in progress, claim it,
  record base SHA, branch, agent/date, plan, and blockers; then move it to In
  Progress (project status) and log milestones on the issue.
- Log on the issue, in sanitized form: changes and files, decisions and reasons,
  commands and outputs, tests not run and why, risks, migrations/compatibility/
  rollback, and links to PRs/commits. Never paste secrets, tokens, private
  infrastructure details, or contributor data.
- Separate **Implemented** from **Validated**. Do not close until acceptance
  criteria are met and verified; physical, external, or real-service checks
  remain explicitly pending. Do not claim deployment from a merge.
- Proposed project statuses: Backlog, Ready, In Progress, Blocked, Review,
  Done. No invented assignees or dates.
