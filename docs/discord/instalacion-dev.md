# Instalación DEV — Discord × Ventero

Solo DEV. No usar tokens reales en documentación, chat, logs ni repositorio.

## 1. Crear aplicación y bot en el portal DEV

1. Portal de desarrolladores de Discord → New Application. Anotar
   `Application ID` y `Public Key` (nunca secretos).
2. OAuth2 → Redirects: añadir exactamente
   `http://localhost:5173/api/v1/auth/callback`.
3. OAuth2 URL Generator: scopes `identify`, `guilds.members.read`. Invitar el
   bot con `bot` + `applications.commands` a la guild DEV (solo DEV).
4. Bot → Reset Token. Guardar el token solo en `~/.env` local con modo 600.
5. Copiar los IDs decimales de la guild y de los roles admin/reviewer/
   researcher (Server Settings → Roles) y del canal de investigación.

## 2. Variables locales

Añadir a `.env` (ver `.env.example`; los valores no se versionan):

```env
APP_ENV=development
VENTERO_EXECUTION_MODE=simulation
SIMULATION_STEP_MS=200
DISCORD_CLIENT_ID=<application-id-decimal>
DISCORD_CLIENT_SECRET=<client-secret>
DISCORD_GUILD_ID=<guild-id-decimal>
DISCORD_OAUTH_REDIRECT_URI=http://localhost:5173/api/v1/auth/callback
DISCORD_ROLE_ADMIN=<role-id-decimal>
DISCORD_ROLE_REVIEWER=<role-id-decimal>
DISCORD_ROLE_RESEARCHER=<role-id-decimal>
# Admin de dashboard: IDs decimales de usuario Discord (no roles), separados por coma.
VENTERO_ADMIN_DISCORD_IDS=<tu-user-id-decimal>
DISCORD_INTERACTIONS_ENABLED=false
DISCORD_PUBLIC_KEY=<64-hex>
DISCORD_BOT_TOKEN=<bot-token>
DISCORD_ALLOWED_CHANNEL_IDS=<canal-id-decimal,otro-id>
DISCORD_SUBMISSIONS_ENABLED=false
DISCORD_DEV_APPLICATION_ID=<application-id-decimal>
DISCORD_DEV_GUILD_ID=<guild-id-decimal>
```

## 3. Primero OAuth2

1. `bun run db:migrate`.
2. `bun run dev`.
3. Abrir `http://localhost:5173/api/v1/auth` (redirige a Discord) o
   `...&format=json` para obtener la URL.
4. Autorizar en la guild DEV. El callback exige que la cookie
   `ventero_oauth_state` coincida con `state`; un `state` desconocido o
   reutilizado falla con 400. Un usuario fuera de la guild recibe 403.
5. Comprobar sesión en `/api/v1/auth/whoami`: rol resuelto y `roles`
   completos.

Una vez OAuth2 funciona, habilitar interacciones.

## 4. Interacciones firmadas

1. Levantar túnel solo hacia `/api/v1/discord/interactions`. Ejemplos de
   configuración (elegir el que aplique; los binarios no vienen instalados):

```plain
# Cloudflare Tunnel (config.yml)
ingress:
  - hostname: ventero-dev.example.org
    path: ^/api/v1/discord/interactions$
    service: http://localhost:5173
  - service: http_status:404
```

2. En el Portal → Interactions Endpoint URL, pegar
   `https://<tunel>/api/v1/discord/interactions`. Discord envía un PING firmado;
   Ventero responde `{"type":1}`.
3. Poner `DISCORD_INTERACTIONS_ENABLED=true` y reiniciar. Mientras esté en
   `false`, el endpoint responde `404` (cerrado).
4. Poner `DISCORD_SUBMISSIONS_ENABLED=true`. El kill switch de configuración
   (`discord.submissions.enabled`) también debe permitirlo.

## 5. Registro de comandos (solo guild DEV)

```bash
bun run discord:doctor          # comprobaciones offline; nunca imprime secretos
bun run discord:commands:plan   # diff, sin escrituras
bun run discord:commands:apply  # exige allowlist y --apply (incluido en el script)
bun run discord:commands:list            # comandos actuales de la guild
bun run discord:commands:rollback
```

- `plan`/`apply` exigen que `--target` coincida con
  `DISCORD_DEV_APPLICATION_ID:DISCORD_DEV_GUILD_ID` y que `APP_ENV=development`.
- `apply` preserva verbatim comandos no gestionados y guarda snapshot en
  `discord_command_registry`.
- Un segundo `apply` imprime `noop: true` y no reescribe.
- `rollback` restaura solo definiciones previamente gestionadas.
- No existe registro global ni borrado de comandos ajenos.

## 6. Recuperación

- Respuesta `401` en interacciones: reloj del servidor desviado >300 s o
  `DISCORD_PUBLIC_KEY` incorrecta. Corregir y repetir PING desde el portal.
- `404` en interacciones: `DISCORD_INTERACTIONS_ENABLED` en `false`,
  `APP_ENV` no es `development`, o falta configuración.
- Botón "Confirmar" caducado: `/ventero submit` de nuevo; TTL 10 minutos.
- Rol revocado: confirmación deniega y auditoría registra
  `discord.dispatch_denied`.
- Tras reiniciar esquema: `make db:generate && make db:migrate`. La política de proyectos (`discord.projects`) y los templates aprobados se crean explícitamente en PostgreSQL; no hay seed de ejemplo.


## PR runs en DEV

- Mantener `VENTERO_EXECUTION_MODE=simulation` y
  `VENTERO_RUNS_DISPATCH_ENABLED=false` salvo prueba explícita de despacho.
- Configurar `runs.projects` y `runs.profiles` en `config_revisions` y
  aprobar un artefacto en `run_artifacts` con procedencia del SHA de cabeza
  antes de probar `/ventero run pr:12`.
- GitHub App instalada solo en el repositorio de prueba; el bot necesita
  `Pull requests: read/write` para publicar el comentario de estado.
- Las pruebas automáticas no contactan Discord, GitHub ni ClearML: usan
  `fetch` simulado y se omiten limpiamente sin PostgreSQL.
