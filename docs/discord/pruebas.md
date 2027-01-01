# Pruebas — Ventero × Discord

Pruebas 100 % offline: sin red externa, sin credenciales reales, sin ClearML.
Las pruebas con PostgreSQL se omiten limpiamente si la base no está accesible.

## Suites añadidas

| Archivo | Cobertura |
|---|---|
| `tests/discord-config.test.ts` | Validación decimal IDs, mapa de roles único, allowlist DEV, entitlements múltiples, modo de ejecución y rechazo de simulación en producción. |
| `tests/discord-signature.test.ts` | Firma Ed25519 válida, cuerpo alterado, clave incorrecta, cabeceras faltantes/malformadas, skew >300 s, `safeEqual`. |
| `tests/discord-commands.test.ts` | Plan de primer registro, segunda aplicación no-op, preservación de comandos no gestionados, deriva detectada. |
| `tests/oauth-flow.test.ts` | Autorización con PKCE, state de un solo uso, entitlements múltiples, outsider, no miembro 403, fallo de token 502. |
| `tests/discord-interactions.test.ts` | PING firmado, aplicación incorrecta, guild/canal/rol inválidos fail-closed, deduplicación por interacción. |
| `tests/discord-submit-simulation.test.ts` | Submit → preview, clic cruzado denegado, confirmar crea un único job DISCORD, replay no duplica, cancelación veraz. |
| `tests/zero-executor.test.ts` | Matriz de capacidades, guiones de ruta 403/409, cancelación `RUNNING`→`CANCELLING`, sin mutación para no-admin. |
| `tests/run-parse.test.ts` | Parser de referencias de PR aceptadas y rechazadas. |
| `tests/run-policy.test.ts` | Política de admisión: PR abierto/no borrador, repo base, forks, perfil y artefacto aprobados, digest exacto. |
| `tests/runs-format.test.ts` | Comentarios públicos sin IDs de Discord, métricas no inventadas, deltas solo con baseline comparable. |
| `tests/runs-service.test.ts` | Slice offline con PostgreSQL: admite una vez, un job simulado, hilo/comentario únicos, duplicados, rerun enlazado, bloqueo por SHA/rol/artefacto, cancelación con evidencia, replay tras fallo de GitHub. |
| `tests/clearml-cancel-mapping.test.ts` | `stopped` solo es `CANCELLED` si el job estaba en `CANCELLING`. |

## Ejecutar

```bash
bun run lint:types
bun run check
bun run test
```

Solo Discord offline:

```bash
bunx vitest run tests/discord-config.test.ts tests/discord-signature.test.ts \
  tests/discord-commands.test.ts tests/oauth-flow.test.ts \
  tests/discord-interactions.test.ts tests/discord-submit-simulation.test.ts \
  tests/zero-executor.test.ts
```

## Evidencias

Ver `docs/discord/evidencias/` para el último volcado de resultados y la
verificación del runbook.
