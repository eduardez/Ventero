# Verificación — anexo 01 (PR runs)

Fecha: 2027-01-01. Sin contacto con Discord, GitHub ni ClearML reales; los
tests usan `fetch` simulado y PostgreSQL local.

Nota histórica (revisión 2027-01-02): esta verificación offline corresponde al
cierre del anexo 01. La cadena real en laboratorio se verificó después con
GitHub App real, ClearML real y ClearML Agent supervisado por Maritornes
(V-1187/V-1188, PR #2 sandbox); Discord real sigue pendiente y producción
cerrada.

## Comandos ejecutados

- `bun run db:generate` → `drizzle/0006_purple_pete_wisdom.sql`
- `bun run db:migrate` → `migrations applied successfully!`
- `bun run lint:types` → `tsc --noEmit` limpio
- `bun run check` → `999 FILES 0 ERRORS 0 WARNINGS`
- `bun run test` → 24 archivos / 109 tests, incluidos:
  - `tests/run-parse.test.ts`
  - `tests/run-policy.test.ts`
  - `tests/runs-format.test.ts`
  - `tests/runs-service.test.ts`
  - `tests/clearml-cancel-mapping.test.ts`
- `bun run build` → build completado

## Cubierto por la suite offline

- `/ventero run pr:` acepta alias y URL; rechaza issues, forks, otros repos y
  enlaces ambiguos.
- Admite un único job simulado por clave activa; duplicado devuelve el run
  existente; `rerun` crea un run nuevo enlazado y un único comentario
  actualizado por edición.
- Bloquea por SHA sin artefacto aprobado, PR cerrado o rol revocado antes de
  crear compute.
- Cancelación pasa por `CANCELLING` y solo confirma `CANCELLED` con evidencia.
- `stopped` de ClearML solo es `CANCELLED` si el job estaba `CANCELLING`.
- Fallo permanente de GitHub queda `failed`, el replay reencola sin duplicar
  comentario.
- Contrato OpenAPI actualizado para `POST /api/v1/discord/runs/{id}/replay`.

## Límite conocido

La prueba con la GitHub App real y ClearML real queda fuera de esta suite
offline; requiere autorización explícita y credenciales de entorno no
registradas en el repositorio.
