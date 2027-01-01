# Comandos — `/ventero`

Solo guild DEV, solo registro por `scripts/discord/commands.ts`.

| Subcomando | Rol | Efecto |
|---|---|---|
| `ping` | admin, reviewer, researcher | Comprueba alcanzabilidad de interacciones. |
| `whoami` | admin, reviewer, researcher | Muestra identidad, roles y entitlements. |
| `help` | admin, reviewer, researcher | Lista de comandos. |
| `templates` | admin, researcher | Plantillas aprobadas en PostgreSQL. |
| `preview` | admin, researcher | Preview de manifiesto/hash/cuota/scheduling; no reserva ni escribe. |
| `submit` | admin, researcher | Crea preview efímera con botones Confirmar/Descartar (TTL 10 min). |
| `jobs [state]` | admin, reviewer, researcher | Lista jobs propios (admin: todos). |
| `status job:<id>` | admin, reviewer, researcher | Estado del job propio. |
| `cancel job:<id>` | admin, reviewer, researcher | Pide cancelación de job propio; `RUNNING`→`CANCELLING` hasta confirmación del ejecutor. |
| `results job:<id>` | admin, reviewer, researcher | Artefactos y métricas del job propio. |

## Confirmación

1. `/ventero submit template:<name> project:<project-id> params:"key=value"`.
2. Revisar resumen y pulsar **Confirm submission** o **Discard**.
3. La confirmación:
   - reivindica el componente de forma atómica;
   - revalida rol en vivo por REST;
   - comprueba kill switch, modo simulación, política de proyecto y hash del
     manifiesto;
   - admite un único job (`origin=DISCORD`, `environment=development`,
     `official=false`);
   - intenta preflight/despacho simulado; si falla, el job queda creado pero
     no despachado y se registra `discord.dispatch_denied`.
4. Un segundo clic no crea otro job.

## Contrato de comandos

`MANAGED_COMMANDS` en `src/lib/server/discord/commands.ts` es la definición
authoritative. `planCommands` compara forma canónica (`normalizeCommand`) y
preserva comandos no gestionados.

## Registro

```bash
bun run discord:commands:plan
bun run discord:commands:apply
bun run discord:commands:list
bun run discord:commands:rollback
```
