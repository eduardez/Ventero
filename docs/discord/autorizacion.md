# Autorización — Ventero × Discord

## Matriz de capacidades web/API

| Rol | Capacidades |
|---|---|
| `admin` | todas |
| `reviewer` | `jobs:read:any`, `workers:read`, `queue:read`, `audit:read` |
| `researcher` | `jobs:read:own` |
| `outsider` | ninguna |

Fuente única: `src/lib/schemas/domain.ts`.

El rol `admin` de dashboard se concede **solo** por identidad OAuth2
verificada presente en `VENTERO_ADMIN_DISCORD_IDS` (env/Secret, IDs decimales
separados por coma, nunca números JS). `DISCORD_ROLE_ADMIN` y demás
`DISCORD_ROLE_*` quedan como contexto de permisos de ejecución en
interacciones Discord y no otorgan acceso al dashboard. Sin allowlist, la
sesión OAuth2 es `outsider` y el dashboard responde 403.

## Consecuencias

- Researcher, reviewer y outsider no pueden crear, aprobar, despachar,
  reintentar, clonar ni cancelar jobs por web o API. `POST /api/v1/jobs` exige
  `jobs:launch:admin`; el wizard `/jobs/new` exige la misma capacidad en
  `+page.server.ts`.
- La UI de jobs y overview oculta controles de creación y ciclo de vida fuera
  de `admin`.
- Las sumisiones de investigación solo entran por interacciones firmadas de
  Discord, que resuelven el rol mediante `DISCORD_ROLE_*` y lo revalidan en
  vivo en confirmación y despacho.

## Comandos por rol (interacciones)

| Comando | admin | reviewer | researcher |
|---|---|---|---|
| `/ventero ping`, `whoami`, `help` | sí | sí | sí |
| `templates`, `preview`, `submit` | sí | no | sí |
| `jobs`, `status`, `cancel`, `results` | sí | sí | sí |

- `cancel` solo permite jobs propios salvo que el actor sea admin.
- `results` solo muestra artefactos del job propio y nunca URLs internas ni
  identificadores de host.
- Un usuario sin rol mapeado recibe denegación explícita (fail-closed).

## Discreción y auditoría

- Los botones de confirmación pertenecen al actor, guild, canal, proyecto y
  versión; clic de otro usuario se deniega.
- Un botón ya consumido no crea un segundo job.
- Cada confirmación registra `discord.submission_confirmed`; denegaciones de
  despacho registran `discord.dispatch_denied`.


## PR runs (anexo 01)

`/ventero run pr:<ref>` y `/ventero rerun run:<id>` requieren rol researcher o
admin con membresía y rol revalidados en vivo; `/ventero status run:<id>` es
visible al solicitante, al staff del proyecto y en el hilo del run;
`/ventero cancel run:<id>` exige ser solicitante o admin. `rerun` y `cancel`
requieren confirmación con botón de un solo uso (TTL 10 min, ligado a actor,
guild, canal/hilo, proyecto y versión). Un actor de otro proyecto recibe un
error genérico sin detalles del run. `POST /api/v1/discord/runs/{id}/replay`
requiere `config:write`, MFA y mismo origen.
