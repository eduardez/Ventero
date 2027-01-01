# Evidencias — Ventero × Discord

Fecha: 2027-01-01. Comandos ejecutados en local, sin red externa.

## `bun run lint:types`
```
$ tsc --noEmit
(sin errores)
```

## `bun run check`
```
989 FILES 0 ERRORS 0 WARNINGS 0 FILES_WITH_PROBLEMS
```

## `bun run test`
```
Test Files  18 passed (18)
Tests       87 passed (87)
```

## `bun run build`
```
✓ built in 635ms
Using @sveltejs/adapter-node
✔ done
```

## Migración
```
$ bun run db:generate
drizzle/0003_demonic_mac_gargan.sql
```

## Verificación final (tras endurecimiento de auto-admin)

Comandos locales ejecutados sin red externa el 2027-01-01:

```text
$ bun run lint:types
(pasa; tsc --noEmit sin errores)

$ bunx vitest run tests/discord-config.test.ts tests/discord-signature.test.ts \
  tests/discord-commands.test.ts tests/oauth-flow.test.ts \
  tests/discord-interactions.test.ts tests/discord-submit-simulation.test.ts \
  tests/zero-executor.test.ts tests/domain-logic.test.ts tests/jobs-api.test.ts
Test Files  9 passed (9)
Tests       46 passed (46)

$ bun run check
989 FILES 0 ERRORS 0 WARNINGS 0 FILES_WITH_PROBLEMS

$ VENTERO_DISABLE_SCHEDULER=1 bun run test
Test Files  18 passed (18)
Tests       87 passed (87)

$ bun run build
✓ built in 595ms (client) / 1.65s (server)
Using @sveltejs/adapter-node
✔ done

$ git diff --check
(sin errores)
```

Verificación de la puerta de auto-admin en producción:

```json
{"production":false,"nodeProduction":false,"developmentNoCreds":true,"developmentNodeProd":true}
```

`discord:doctor` con variables DEV ficticias y `VENTERO_EXECUTION_MODE=simulation`
devolvió `ready: true` y `live_identity: null`; no se contactó Discord.
