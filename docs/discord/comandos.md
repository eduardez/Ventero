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
   - reivindica el componente Discord de forma atómica (deduplicación de
     interacción; no es un claim de ejecución de nodo);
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

## Ejecución de PR (anexo 01)

| Subcomando | Rol | Efecto |
|---|---|---|
| `run pr:<ref>` | admin, researcher | Resuelve el PR del repositorio del canal, aplica política aprobada y despacha un único intento. Acepta `12`, `#12`, `PR12`, `owner/repo#12` o URL de PR. |
| `status run:<id>` | solicitante, admin, reviewer del proyecto | Estado de admisión, ejecución, entrega y motivo de bloqueo. |
| `cancel run:<id>` | solicitante, admin | Confirmación obligatoria; `CANCELLING` hasta evidencia del ejecutor. |
| `rerun run:<id>` | admin, researcher con rol vigente | Confirmación obligatoria; crea un run nuevo enlazado al anterior. |

`/ventero run pr:12` no admite issues, forks, otros repositorios ni enlaces
ambiguos. Si la política bloquea, el mensaje indica el motivo y no se crea
ningún job. Un run activo duplicado devuelve el hilo existente; un resultado
terminal repetido no reejecuta sin `rerun`.

Confirmar `rerun` o `cancel` abre un botón de un solo uso, ligado a actor,
guild, canal/hilo, proyecto y versión, con TTL de 10 minutos. El botón revalida
el rol en vivo antes de actuar.

## Logs de entrenamiento

| Subcomando | Rol | Efecto |
|---|---|---|
| `logs run:<id> [lines:25]` | solicitante, admin, reviewer/researcher del proyecto | Últimas líneas de consola de la tarea ClearML (`events.get_task_log`), saneadas; máximo 100 líneas inline. |

- Cursor por run en `run_log_cursors` (`last_scroll_id` + `last_event_timestamp`):
  reanuda desde el `scroll_id` guardado y, si expiró, relee desde `head`
  filtrando por timestamp para no duplicar líneas. Los logs completos permanecen
  en ClearML; Ventero solo guarda cursor y un extracto acotado.
- El hilo Discord recibe actualizaciones de estado como máximo cada 30 s
  (`VENTERO_LOG_STATUS_INTERVAL_MS`): mismas fechas de estado editan el mensaje
  de estado existente; una transición de estado publica un mensaje nuevo.
- El comentario del PR solo incluye un extracto `<details>` de ≤25 líneas cuando
  el perfil aprobado tiene `logExcerptPublic: true` (por defecto `false`).
- La redacción de secretos es **best-effort** (patrones de tokens, `Bearer`,
  `api_key=`, claves ClearML, IPs/hosts internos). Un formato de secreto no
  contemplado puede pasar: no escriba secretos en logs de entrenamiento.
