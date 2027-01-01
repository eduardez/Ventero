# Agentes y skills — Ventero

Mapa de trabajo de agentes en este repositorio. El contrato vinculante es
`AGENTS.md`; los contratos de producto y visual viven en `PRODUCT.md` y
`DESIGN.md`; la arquitectura en `docs/architecture.md`.

## Skills

Instaladas con `npx skills add` en `.agents/skills/` (canónico), con symlinks en
`.claude/skills/` y versiones fijadas en `skills-lock.json`.

| skill | origen | uso aquí |
|---|---|---|
| `verification-before-completion` | `obra/superpowers` | no declarar hecho sin check real ejecutado |
| `iterate-until-verified` | `MengTo/Skills` | bucles de verificación en tareas sustanciales |
| `domain-modeling` | `mattpocock/skills` | términos y ADR cuando falta una decisión única |
| `codebase-design` | `mattpocock/skills` | diseño de módulos de `src/lib/server/` y `schemas/` |
| `tdd` | `mattpocock/skills` | tests de comportamiento antes del cambio |
| `vite`, `vitest` | `antfu/skills` | configuración y ejecución de build/test |
| `typescript-advanced-types` | `wshobson/agents` | tipos estrictos en `src/` |
| `web-design-guidelines` | `vercel-labs/agent-skills` | revisión de UI contra buenas prácticas |
| `svelte-code-writer`, `svelte-core-bestpractices` | `sveltejs/ai-tools` | Svelte 5 y SvelteKit |
| `writing-for-agents` | `mattpocock/skills` | escribir `AGENTS.md`/docs para agentes |
| `writing-clearly-and-concisely` | `softaworks/agent-toolkit` | prosa de docs y mensajes |

Skills propias previas, sin cambios: `ventero-reliability` (servicios, rutas,
schema, scheduler, outbox, nodos, auth, transiciones), `ventero-testing`
(Vitest en `tests/`, sin red), `ventero-ui` (contrato `DESIGN.md`, primitivas).

Contexto de features recientes: los runs de PR viven en `src/lib/server/runs/`
(y su doc operativa es `docs/discord/github-clearml.md`); el descubrimiento de
workers ClearML en `src/lib/server/workers/inventory.ts` +
`src/lib/server/clearml/workers.ts`.

`review` y `writing-great-skills` no existen con ese nombre en la fuente actual
(`mattpocock/skills` renombró; `review` vive en la rama
`rename/review-to-code-review` y `writing-great-skills` → `writing-for-agents`).
`iterate-until-verified` se instala con la URL de subdirectorio de
`MengTo/Skills`.

## Agentes de proyecto (`.omp/agents/`)

| agente | rol | límites |
|---|---|---|
| `ventero-planner` | plan a nivel de archivo, invariantes, riesgos, checks | solo lectura |
| `ventero-implementer` | aplica el plan en el alcance asignado | sin efectos externos ni commits |
| `ventero-reviewer` | revisión independiente del diff | solo lectura, `path:line` |

Reglas heredadas por subagentes: `.omp/RULES.md`.

## Flujo

1. Planner lee `AGENTS.md`, `PRODUCT.md`, `DESIGN.md`, `docs/architecture.md` y
   el código afectado; devuelve plan, invariantes y checks.
2. Implementer edita solo su alcance y ejecuta checks acotados.
3. Reviewer revisa sin efectos externos y reporta bloqueantes.
4. Agente principal integra y ejecuta el check final del repositorio.

## Verificación

```bash
bun run check        # SvelteKit sync + svelte-check; obligatorio tras editar .svelte
bun run lint:types   # tsc --noEmit
bun run test         # Vitest, sin red externa
bun run build        # build de producción cuando aplique
```

Tests con PostgreSQL detectan base ausente y se saltan limpiamente. Nunca usar
credenciales reales ni contactar ClearML/Discord/GitHub.
