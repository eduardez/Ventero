---
name: ventero
description: iOS 26 Liquid Glass operator console for the CervantesLabs GPU fleet
colors:
  background: oklch(0.125 0.002 265)
  foreground: oklch(0.96 0.002 265)
  primary: oklch(0.62 0.12 252)
  muted: oklch(0.25 0.002 265)
  muted-foreground: oklch(0.7 0.004 265)
  border: oklch(0.32 0.002 265)
  card: oklch(0.185 0.002 265)
  overlay: oklch(0.03 0.002 265 / 0.66)
  destructive: oklch(0.68 0.2 25)
  success: oklch(0.76 0.16 150)
  warning: oklch(0.8 0.16 80)
typography:
  display: Figtree Variable
  body: Figtree Variable
  mono: JetBrains Mono Variable
rounded:
  control: 12px
  card: 20px
  floating: 24px
  pill: 9999px
---

# Ventero Design System

## Creative north star

**The Calm Studio, for the night shift.** Ventero is a focused operator console for a GPU fleet, not a generic admin dashboard. It should feel spare, balanced, quietly confident, and easy to scan when the operator is tired. Product truth and operator safety outrank visual novelty.

The visual contract is an iOS-material dark console: near-black system canvas, elevated translucent gray surfaces with frosted backdrop blur, 20px grouped-card radii, system blue as the single accent, and 60%-label secondary text. Ventero's IA, routes, copy, and behaviors stay Ventero's own.

## Color

All interface colors use semantic oklch tokens in `src/app.css`; no Tailwind palette colors in components. Palette is the iOS system-color set: near-black canvas, elevated gray ladder, system blue accent.

- **Canvas** — `--background: oklch(0.125 0.002 265)` (`#060607`). The default page surface, carrying two faint radial light fields (`--canvas-glow-a`, `--canvas-glow-b`) that frosted panels blur.
- **Text** — `--foreground: oklch(0.96 0.002 265)` (`#f1f2f3`), `--primary-foreground: oklch(0.14 0.03 260)` (near-black ink lands on system blue at 5.5:1; white would only reach 3.5:1).
- **Elevated ladder** — `--card: oklch(0.185 0.002 265)`, `--popover: oklch(0.215 0.002 265)`, `--secondary: oklch(0.225 0.002 265)`, `--muted: oklch(0.25 0.002 265)`. Surfaces stay nearly flat: translucent fills (`--glass-fill: oklch(0.2 0.002 265 / 0.82)`, `--glass-fill-strong: oklch(0.185 0.002 265 / 0.92)`), `backdrop-filter: blur(18px) saturate(140%)`, a 5.5% inset top highlight, no colored gradient sheen. Non-blur environments fall back to opaque `--card`.
- **Quiet text** — `--muted-foreground: oklch(0.7 0.004 265)` (`#9d9ea1`), the iOS 60%-label gray, for descriptions and meta text. 7.5:1 on canvas.
- **Edge** — `--border: oklch(0.32 0.002 265)`. Panels carry a near-uniform masked hairline (`.border-gradient` / `.surface-card::before`): `--glass-border-a`/`-b`/`-c` are 7.5–11.5% white, no blue tint, painted in the 1px padding box, never over content. Canvas glows are two 2–3.5% neutral radial fields, no colored wash.
- **System blue (softened)** — `--primary: oklch(0.62 0.12 252)` (`#4c89cc`); chroma pulled back from iOS `#0A84FF` to read calm on the dark console. The single accent for primary actions, active states, focus, links, and information.
- **System Red / Green / Amber** — `--destructive: oklch(0.68 0.2 25)`, `--success: oklch(0.76 0.16 150)`, `--warning: oklch(0.8 0.16 80)`. State only, rendered as badge/label washes, never as a side stripe.
- **Overlay** — `--overlay: oklch(0.04 0.004 265 / 0.62)` for modal scrims. Never raw black.

Light mode is iOS light, not an invert: `html.light` sets system-gray canvas `oklch(0.955 0.004 285)` (`#f0f0f3`), white grouped cards `oklch(1 0 0)`, secondary surfaces `oklch(0.93 0.005 265)`, label ink `oklch(0.215 0.004 265)` (`#18191b`), secondary label `oklch(0.42 0.01 270)`, system blue `oklch(0.54 0.2 256)`, hairline separator `oklch(0.78 0.005 265)`, overlay `oklch(0.3 0.02 260 / 0.4)`. Dark is the `:root` default; `.dark` does not exist as a class. Soft washes are derived with `color-mix(in oklch, <signal> 12–16%, transparent)` as `--destructive-soft`, `--success-soft`, `--warning-soft`.

The **One Voice Rule**: System Blue is the only brand accent and stays rare, at most 10% of a screen. Red, green, and amber communicate state; they are not competing brand colors.

## Typography

- **Figtree Variable first, rounded system fallback** — body, UI, labels, headings, component internals (`"Figtree Variable"` → `ui-rounded` → `-apple-system`). Figtree is a rounded geometric sans (soft terminals, open apertures) that reads iOS-like on every platform instead of switching to SF Pro outside Apple hardware. Hierarchy comes from size and weight.
- **JetBrains Mono Variable** — ids, SHAs, repos, images, queues, commands, JSON, machine data.
- **Icons** — Phosphor Bold-derived `Icon` glyphs on a 256 viewBox, filled with `currentColor`: thick rounded strokes, soft joins, and compact silhouettes matching the iOS/SF Symbols weight. Semantic names (`overview`, `workers`, `jobs`, …) stay stable in `src/lib/components/ui/icon.svelte`.

Body is 16px / 1.5. Labels are 12px, medium weight, sentence case — never tiny uppercase tracking. Headings are 600 weight with restrained negative tracking (`-0.028em`); the page title is 1.75rem / 1.12 @ 700. Controls are 36px tall with 12px radii and a press-scale of 0.97. Numeric data is tabular.

The **One Family Rule**: do not introduce a second UI font, serif, or decorative display family. The stack is Figtree Variable with `ui-rounded`/`-apple-system` as fallbacks.

## Layout

The shell is a floating module rail (56px) plus contextual submenu panel (16rem) on `md` and up; main content has `min-width: 0`. Default pages cap at 90rem via `.page-chrome`. Under `md`, a fixed full-width bottom bar replaces the rail. Menu and Submenu chips open horizontal chip rails for modules and the current group's pages; the bar also exposes Home, Settings and Theme. Main content carries a mobile-safe bottom inset.

`PageHeader` is the required title row for every dashboard page: title (Figtree 1.75rem/700) + right-aligned actions, with optional status `meta` snippet under the row. No description paragraph below the title. Empty action/meta slots collapse.

Navigation groups live in `src/lib/nav.ts` (`NAV_GROUPS`); update `nav.ts` when routes change.

- **Operations** — Overview, Workers, Jobs.
- **Scheduling** — Queues.
- **Integrations** — Integrations.
- **Administration** — Users, Settings, Audit, API Playground.

Active items expose `aria-current="page"` and get a quiet `bg-primary/15` wash with plain label text, never a heavy accent fill. Hover reveals a small right chevron with a 4px translation. The rail is collapsible; the choice persists in `localStorage` as `ventero-nav-collapsed`.

Login is shell-less and two-column from `md`: form left, job lifecycle panel right. Mobile is form-only. Auth pages are not wrapped in a Card.

## Elevation & Depth

- Resting cards: frosted fill (`--glass-fill-strong`), masked gradient border, 20px radius, `--shadow-card`, inset top highlight, 18px backdrop blur.
- Popovers and modals are the only strong elevation: `--shadow-popover`, `--shadow-modal`, `--glass-popover` with 22px blur.
- Floating rails and panels: 24px radius, translucent fill (`--glass-fill`), subtle border, 20px backdrop blur.
- Controls: 12px radius (`rounded-control`). Cards: 20px (`surface-card`). Floating surfaces, dialogs, toasts, mobile bottom bar: 24px (`rounded-floating` / `rounded-modal`); floating top bar is a pill. Status pills and badges: fully round.

The **Lifted-on-Purpose Rule**: a surface is flat at rest unless it is literally floating above the canvas. Never nest cards. Never use gradient text, decorative glassmorphism, or colored side stripes thicker than 1px. Glass must carry readability: fills stay translucent over the canvas, never chrome-only.

## Motion

`--ease-enter: cubic-bezier(0.25, 0.1, 0.25, 1)` for entrances, hover, and state changes; `--ease-exit: cubic-bezier(0.4, 0, 1, 1)` for dismissals. State transitions are 200ms (`.transition-ui`, including press scale at 150ms); structural transitions 300ms (`.transition-ui-slow`). No page-load choreography. Every authored transition has a `prefers-reduced-motion: reduce` / `motion-reduce:transition-none` path.

## Shapes

- `control` 12px — buttons, inputs, selects, tab pills, nav items, bottom-bar tabs.
- `card` 20px — cards, table containers; 10px inset blocks (code, skeletons).
- `floating` 24px — floating rail, submenu panel, mobile bottom nav, floating top bar (pill).
- `modal` 24px — dialog panels.
- `pill` 9999px — badges and the floating top bar.

## Components

- **Button** — `variant` default (System Blue fill with dark ink), outline (frosted fill + hairline border), ghost, secondary (elevated gray), destructive (soft red wash), link. Sizes `xs`, `sm`, `default`, `lg`, `icon`; `href` renders an `<a>` with button styling. Visible focus: `ring-2 ring-primary/40`; press scales to 0.97.
- **Badge** — pill, 12px; tones map to soft washes (`success`, `warning`, `danger`, `info`, `muted`, `default`); optional `dot`.
- **StatusPill** — colored 8px status mark + state text. Mapping: success (AVAILABLE, COMPLETED, APPROVED, ONLINE), info (BUSY, RUNNING, STARTING, QUEUED, WAITING_FOR_RESOURCES, VALIDATING, PENDING_REVIEW), warning (PAUSED, DRAINING, CANCELLING, SUBMITTED, BLOCKED, PENDING_APPROVAL), danger (FAILED, TIMED_OUT, REJECTED, QUARANTINED, OFFLINE, INTERRUPTED), muted (everything else). Status is always text plus color.
- **Card** — flat at rest, `surface-card` (20px radius, frosted fill, masked gradient edge, inset top highlight); no nested cards.
- **Table** — `surface-card` container with `overflow-x-auto` inner scroller; header row 12px medium `text-muted-foreground`, `border-b border-foreground/10`; cells `text-sm`, `py-3 px-4`; `border-foreground/[0.08]` dividers; row hover `bg-foreground/[0.05]` over 200ms.
- **Input / Select** — `h-9`, 12px radius, `border-foreground/15`, `bg-foreground/[0.06]` in both themes; focus `border-ring` + `ring-2 ring-primary/40`; labels use `.field-label`.
- **Dialog** — `bg-overlay` scrim, `bg-popover` panel, 24px radius, `--shadow-modal`, `max-w-lg` default. Focus moves to first focusable on open, traps Tab, returns to trigger on close, Escape closes.
- **Tabs** — segmented control inside a `bg-foreground/[0.05]` rounded-control container; active is `bg-foreground/10` with inset glass highlight; arrow-key navigation; `aria-selected` preserved.
- **Stat** — `.metric` pattern: 12px muted label, 1.5rem/700 tabular value, 12px muted hint; tone only when semantic (e.g. `danger` for failed jobs > 0).
- **Empty** — centered 16px icon in a `bg-foreground/[0.05]` rounded-control tile with hairline border, 14px/500 title, 12px muted description, optional action.
- **Icons** — 16–18px stroke SVGs from `Icon.svelte`; no emoji in navigation or control names.
- **ThemeToggle** — system → light → dark cycle, persisted as `ventero-theme`; `src/app.html` applies `.light` only when stored theme is `light` (dark is `:root`).

## Do's and Don'ts

- Do keep Electric Blue rare: primary actions, active state, focus, links.
- Do render status as mark plus text, never color alone.
- Do keep destructive actions as soft washes with explicit confirmation naming the next state.
- Do keep machine data (ids, SHAs, JSON, commands) in JetBrains Mono.
- Do keep every measurement and count sourced from live state.
- Do keep glass functional: panels frost the canvas light field, and every panel carries the masked gradient border, not a flat 1px border plus a wide shadow.
- Don't invert the light palette for dark mode; use the cool light glass ladder.
- Don't nest cards or wrap auth pages in a card shell.
- Don't use uppercase kickers, gradient text, or colored side stripes.
- Don't add a second button, field, badge, or navigation system beside the shared primitives.
