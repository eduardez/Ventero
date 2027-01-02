# Arquitectura — Ventero × Discord

## Vista actual (DEV — sumisiones simuladas)

```mermaid
flowchart LR
  U[Usuario Discord] -->|slash /ventero| D[API Discord]
  D -->|POST firmado Ed25519| I["/api/v1/discord/interactions"]
  I --> S[Verificar firma + dedup]
  S --> ACT[Resolver actor: guild, canal, roles]
  ACT --> CMD[Comandos: ping, whoami, templates, preview, submit, jobs, status, cancel, results]
  CMD --> PG[(PostgreSQL)]
  CMD -->|botón confirmar| COMP["handleComponent: claim atómico del componente Discord"]
  COMP --> ROLE[Revalidar rol en vivo]
  COMP --> ADM[admitJob origin=DISCORD]
  ADM --> PG
  ADM --> SIM[Simulación DEV]
  SIM --> PG
  SIM -->|estado/resultados| U
  W[Web/API admin] -->|jobs:launch:admin| PG
```

## Flujo de sumisión firmada

```mermaid
sequenceDiagram
  participant D as Discord
  participant R as /api/v1/discord/interactions
  participant P as PostgreSQL
  D->>R: POST + X-Signature-Ed25519/Timestamp
  R->>R: verificar firma sobre cuerpo crudo
  R->>P: dedup (application_id, interaction_id)
  R->>D: PONG / respuesta efímera
  R->>P: inserción en discord_interactions
  D->>R: click Confirmar (custom_id ventero:confirm:{id})
  R->>P: UPDATE atómico consumed_at (único)
  R->>D: GET member -> roles en vivo
  R->>P: admitJob idempotente discord:{submission.id}
  R->>P: dispatch simulado o denegado por preflight
  R->>P: auditoría discord.submission_confirmed / discord.dispatch_denied
```

## Fronteras de seguridad

- El endpoint de interacciones no usa cookies ni sesiones web.
- El claim atómico de `discord_components` solo deduplica clics de confirmación;
  no es un claim de ejecución: ClearML asigna el trabajo y Maritornes supervisa
  ClearML Agent. Los PR runs usan el flujo de `docs/discord/github-clearml.md`.
- La identidad del actor viene exclusivamente del payload firmado y se
  revalida por REST (`GET /guilds/{guild}/members/{user}`) en confirmación y
  despacho.
- El rol de sesión web se deriva de OAuth2 con `guilds.members.read`.
- `X-Discord-User-ID` no autentica.

## Producción (bloqueada)

Interacciones y registro quedan deshabilitados: `discordBotConfig()` exige
`APP_ENV=development`; `discordRegistrationAllowlist()` exige
`APP_ENV=development`; `VENTERO_EXECUTION_MODE=simulation` se rechaza en
producción. `/api/v1/discord/health` reporta `production_ready: false`.
`docs/discord/instalacion-dev.md` describe DEV; un piloto de producción exige
ADR y revisión de amenazas.
