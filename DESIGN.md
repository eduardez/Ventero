---
name: ventero
description: Calm operator console for the CervantesLabs GPU fleet
colors:
  background: oklch(0.99 0.005 260)
  foreground: oklch(0.2 0.02 260)
  primary: oklch(0.52 0.12 260)
  muted: oklch(0.96 0.03 260)
  muted-foreground: oklch(0.45 0.02 260)
  border: oklch(0.9 0.02 260)
  card: oklch(1 0 0)
  overlay: oklch(0.14 0.015 260 / 0.5)
  destructive: oklch(0.577 0.245 25.326)
  success: oklch(0.6 0.14 145)
  warning: oklch(0.78 0.15 80)
typography:
  display: Sora Variable
  body: Inter Variable
  mono: JetBrains Mono Variable
rounded:
  control: 6px
  card: 12px
  floating: 16px
  pill: 9999px
---

# Ventero Design System

## Creative north star

**The Calm Studio, for the night shift.** Ventero is a focused operator console for a GPU fleet, not a generic admin dashboard. It should feel spare, balanced, quietly confident, and easy to scan when the operator is tired. Product truth and operator safety outrank visual novelty.

The visual contract is inspired by gotoi (Aspa Components' Calm Studio). Ventero's IA, routes, copy, and behaviors stay Ventero's own.

## Color

All interface colors use semantic oklch tokens in `src/app.css`; no Tailwind palette colors in components.

- **Cool Paper** — `--background: oklch(0.99 0.005 260)`. Near-white and cool; never cream or beige.
- **White** — `--card` and `--popover: oklch(1 0 0)`.
- **Ink** — `--foreground: oklch(0.2 0.02 260)`.
- **Mist** — `--muted: oklch(0.96 0.03 260)` for secondary fills and quiet hover states.
- **Quiet ink** — `--muted-foreground: oklch(0.45 0.02 260)` (dark: `oklch(0.76 0.014 260)`) for descriptions and meta text. Keep ≥4.5:1 on the canvas, card, and muted fills.
- **Steel Line** — `--border: oklch(0.9 0.02 260)`, normally rendered at 60% opacity. Dark mode raises the token to `oklch(0.52 0.016 262)` so the same 60% mix still reads without chalking the canvas.
- **Polar Indigo** — `--primary: oklch(0.52 0.12 260)`. The single brand accent for primary actions, active states, focus, links, and information. Dark mode: `oklch(0.76 0.10 262)` — still indigo, not ice.
- **Signal Red / Green / Amber** — `--destructive`, `--success`, `--warning`. State only.
- **Overlay** — `--overlay` for modal scrims. Never raw black.

Dark mode is its own ladder, not an invert: canvas `oklch(0.155 0.016 262)`, card `oklch(0.22 0.018 262)`, popover `oklch(0.27 0.02 262)`, muted/secondary `oklch(0.27 0.016 262)`, sidebar `oklch(0.20 0.017 262)`, input `oklch(0.42 0.016 262)`, overlay `oklch(0.07 0.014 262 / 0.72)`. Soft washes are derived with `color-mix(in oklch, <signal> 12–16%, transparent)` as `--destructive-soft`, `--success-soft`, `--warning-soft`.

The **One Voice Rule**: Polar Indigo is the only brand accent and stays rare, at most 10% of a screen. Green, amber, and red communicate state; they are not competing brand colors.

## Typography

- **Inter Variable** — body, UI, labels, component internals.
- **Sora Variable** — display and brand headings only; never labels or component internals.
- **JetBrains Mono Variable** — ids, SHAs, repos, images, queues, commands, JSON, machine data.

Body is 16px / 1.5. Labels are 12px, medium weight, sentence case — never tiny uppercase tracking. Headings are 600 weight with restrained negative tracking (`-0.02em`). Numeric data is tabular.

The **One Family Rule**: do not introduce another UI font, serif, or decorative display family.

## Layout

The shell is a floating module rail (56px) plus contextual submenu panel (16rem) on `md` and up; main content has `min-width: 0`. Default pages cap at 90rem via `.page-chrome`. Under `md`, a fixed full-width bottom bar replaces the rail. Menu and Submenu chips open horizontal chip rails for modules and the current group's pages; the bar also exposes Home, Settings and Theme. Main content carries a mobile-safe bottom inset.

`PageHeader` is the required title row for every dashboard page: title (Sora 1.5rem/600) + right-aligned actions, with optional status `meta` snippet under the row. No description paragraph below the title. Empty action/meta slots collapse.

Navigation groups live in `src/lib/nav.ts` (`NAV_GROUPS`); update `nav.ts` when routes change.

- **Operations** — Overview, Workers, Jobs.
- **Scheduling** — Queues.
- **Integrations** — Integrations.
- **Administration** — Users, Settings, Audit.
- **Development** — API Playground.

Active items expose `aria-current="page"` and get a quiet `bg-muted/60` surface with a thin ring, never a heavy accent fill. Hover reveals a small right chevron with a 4px translation. The rail is collapsible; the choice persists in `localStorage` as `ventero-nav-collapsed`.

Login is shell-less and two-column from `md`: form left, job lifecycle panel right. Mobile is form-only. Auth pages are not wrapped in a Card.

## Elevation & Depth

- Resting cards: `--card`, 1px `color-mix(border 60%)`, 12px radius, `--shadow-card`.
- Popovers and modals are the only strong elevation: `--shadow-popover`, `--shadow-modal`.
- Floating rails and panels: 16px radius, translucent theme surface, subtle border, 8px backdrop blur.
- Controls: 6px radius. Status pills and badges: fully round.

The **Lifted-on-Purpose Rule**: a surface is flat at rest unless it is literally floating above the canvas. Never nest cards. Never use gradient text, decorative glassmorphism, or colored side stripes thicker than 1px.

## Motion

`--ease-enter: cubic-bezier(0, 0, 0.2, 1)` for entrances, hover, and state changes; `--ease-exit: cubic-bezier(0.4, 0, 1, 1)` for dismissals. State transitions are 200ms (`.transition-ui`); structural transitions 300ms (`.transition-ui-slow`). No page-load choreography. Every authored transition has a `prefers-reduced-motion: reduce` / `motion-reduce:transition-none` path.

## Shapes

- `control` 6px — buttons, inputs, selects, tab pills, nav items.
- `card` 12px — cards, table containers, code blocks.
- `floating` 16px — floating rail, submenu panel, mobile bottom nav.
- `modal` 16px — dialog panels.
- `pill` 9999px — badges only.

## Components

- **Button** — `variant` default (Polar Indigo fill), outline (border + background), ghost, secondary (Mist fill), destructive (soft red wash), link. Sizes `xs`, `sm`, `default`, `lg`, `icon`; `href` renders an `<a>` with button styling. Visible focus: `ring-2 ring-primary/30`.
- **Badge** — pill, 12px; tones map to soft washes (`success`, `warning`, `danger`, `info`, `muted`, `default`); optional `dot`.
- **StatusPill** — colored 8px status mark + state text. Mapping: success (AVAILABLE, COMPLETED, APPROVED, ONLINE), info (BUSY, RUNNING, STARTING, QUEUED, WAITING_FOR_RESOURCES, VALIDATING, PENDING_REVIEW), warning (PAUSED, DRAINING, CANCELLING, SUBMITTED, BLOCKED, PENDING_APPROVAL), danger (FAILED, TIMED_OUT, REJECTED, QUARANTINED, OFFLINE, INTERRUPTED), muted (everything else). Status is always text plus color.
- **Card** — flat at rest, `surface-card`; no nested cards.
- **Table** — `surface-card` container; header row `bg-muted/50` 12px medium; cells `text-sm`, `py-2.5 px-3`; `border-border/60` dividers; row hover `bg-muted/40` over 200ms.
- **Input / Select** — `h-8`, 6px radius, `border-input`, transparent background (light) / `bg-input/30` (dark); focus `border-ring` + `ring-2 ring-primary/30`; labels use `.field-label`.
- **Dialog** — `bg-overlay` scrim, `bg-popover` panel, 16px radius, `--shadow-modal`, `max-w-lg` default. Focus moves to first focusable on open, traps Tab, returns to trigger on close, Escape closes.
- **Tabs** — pill tabs inside a `bg-muted/50` rounded container; active is `bg-card shadow-sm`; arrow-key navigation; `aria-selected` preserved.
- **Stat** — `.metric` pattern: 12px muted label, 1.5rem/600 tabular value, 12px muted hint; tone only when semantic (e.g. `danger` for failed jobs > 0).
- **Empty** — centered 16px icon in a `bg-muted/50` rounded tile, 14px/500 title, 12px muted description, optional action.
- **Icons** — 16–18px stroke SVGs from `Icon.svelte`; no emoji in navigation or control names.
- **ThemeToggle** — system → light → dark cycle, persisted as `ventero-theme`; `src/app.html` applies `.dark` before first paint.

## Do's and Don'ts

- Do keep Polar Indigo rare: primary actions, active state, focus, links.
- Do render status as mark plus text, never color alone.
- Do keep destructive actions as soft washes with explicit confirmation naming the next state.
- Do keep machine data (ids, SHAs, JSON, commands) in JetBrains Mono.
- Do keep every measurement and count sourced from live state.
- Don't invert the light palette for dark mode; use the night ladder.
- Don't nest cards or wrap auth pages in a card shell.
- Don't use uppercase kickers, gradient text, decorative glass, or colored side stripes.
- Don't add a second button, field, badge, or navigation system beside the shared primitives.
