---
name: ventero-ui
description: UI design and implementation for Ventero (SvelteKit, Calm Studio). Use when editing a page, component, layout, form, table, dialog, navigation, or style under src/routes/(dashboard)/, src/lib/components/, src/app.css, or src/lib/nav.ts; when reviewing a screen or discussing the visual contract.
---

# Ventero UI

Product contract: `PRODUCT.md`. Visual contract: `DESIGN.md` (Calm Studio,
Cool Paper, Polar Indigo, Inter/Sora/JetBrains Mono, elevation and motion). Live
navigation IA is in `src/lib/nav.ts`; the shell is in `src/lib/components/aspa/`.

## Golden rule

Reuse the installed primitive before writing markup. Pages and features compose;
`ui/*` implements controls; `aspa/*` implements the shell; `geist/*` implements
the theme toggle. Do not create a second `.btn`, `.field`, `.card`, or
navigation system.

Reference components in this repo:

- `ui/button.svelte`, `ui/input.svelte`, `ui/select.svelte`, `ui/dialog.svelte`,
  `ui/card.svelte`, `ui/badge.svelte`, `ui/table.svelte`, `ui/tabs.svelte`,
  `ui/toast.svelte`, `ui/empty.svelte`, `ui/stat.svelte`,
  `ui/status-pill.svelte`, `ui/icon.svelte`.
- `aspa/page-header.svelte`, `aspa/layout-shell.svelte`, `aspa/sidebar.svelte`,
  `aspa/mobile-nav.svelte`.
- `geist/theme-toggle.svelte`.

## Flow

1. Read `DESIGN.md`, `PRODUCT.md`, and the page or component you will touch.
2. Check whether the control already exists in `ui/*`; if not, create it in
   `src/lib/components/ui/` and use it from the page.
3. Keep headers in `PageHeader` (`title`, `meta`, `actions`); do not add a
   description below the title or restyle `.page-header` per route.
4. Add new routes to `NAV_GROUPS` in `src/lib/nav.ts` and verify the desktop and
   mobile shell.
5. For `.svelte`, run `bun run check`; if the change is visual, inspect the
   route in a browser and compare against `DESIGN.md`.

## Visual contract

- **Color**: semantic tokens from `src/app.css` only (Cool Paper, White, Ink,
  Mist, Quiet ink, Steel Line, Polar Indigo, Signal Red/Green/Amber, Overlay).
  Polar Indigo is the only accent and stays rare (<=10% of the screen);
  green/amber/red mean state only.
- **Typography**: Inter Variable for UI, Sora Variable for display/brand
  headings only, JetBrains Mono for ids, SHAs, repos, images, queues, commands,
  and JSON. Do not introduce another family.
- **Elevation**: resting cards are flat (`--card`, 1px border at 60%, 12px
  radius, `--shadow-card`); popovers/modals use
  `--shadow-popover`/`--shadow-modal`; floating rails use 16px radius,
  translucent surface, and 8px blur. Do not nest cards, use decorative
  gradients/glassmorphism, or add colored side stripes thicker than 1px.
- **Shape**: control 6px, card 12px, floating 16px, modal 16px, pill 9999px. Do
  not inflate gaps, paddings, or radii.
- **Motion**: `--ease-enter` / `--ease-exit`; 200ms for state, 300ms for
  structure; every authored transition has `motion-reduce:transition-none` or
  `@media (prefers-reduced-motion: reduce)`. No page-load choreography.
- **States**: status is always text plus color (`StatusPill` or `Badge` with a
  mark); empty states include the next action; errors are recoverable;
  destructive actions use explicit confirmation naming the next state (never
  `window.confirm`/`window.prompt` in new UI).

## SvelteKit layout traps

- Scrollable panels: `min-h-0 min-w-0 flex-1 overflow-auto`; `overflow-hidden`
  only for chrome. Tables, `<pre>`, and long markdown use `overflow-x-auto`.
- In flex columns, the bottom compositor/input uses `shrink-0`; the upper list
  uses `flex-1 min-h-0 overflow-auto`.
- Do not use `max-h-*` + `overflow-hidden` to clip mobile detail; let the panel
  scroll.
- `cn()` is a function imported from `src/lib/utils.ts`, never a Tailwind class.
- `<svelte:window>`, `<svelte:head>`, and `<svelte:body>` stay at the top level,
  never inside a block or element.
- Before saving: balanced tags, no extra `{/if}`, no truncated queues.
- `MobileNav`: targets >=44px, bottom safe area, no `autofocus` on search, no
  desktop-to-mobile flash.
- Do not duplicate the shell: `LayoutShell` already mounts `Sidebar`,
  `MobileNav`, and `ToastViewport`.

## Verification

- `bun run check` after any `.svelte` change.
- `bun run lint:types` and `bun run test` when logic or contracts change.
- If the screen is visible, check desktop and mobile; review focus, keyboard,
  AA contrast, and reduced motion.
- Do not edit `src/app.css` to create a system parallel to the primitives; tokens
  and layout utilities live there.

## Boundaries

Do not import gotoi's IA, components, business rules, or issue flows. Ventero
has its own shell, routes, state, and contracts.
