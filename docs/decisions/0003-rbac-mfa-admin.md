# ADR-0003 — RBAC fail-closed, MFA y auto-admin de desarrollo

Estado: aceptado.

## Contexto

Las operaciones privilegiadas (lanzar, aprobar, cancelar, gestionar nodos o
configuración) exigen capacidades explícitas. En desarrollo local sin Discord
configurado se necesita acceso fluido.

## Decisión

- `ROLE_CAPABILITIES` en `src/lib/schemas/domain.ts` es la matriz única de
  capabilities.
- Lanzamiento admin exige `jobs:launch:admin`, header `Origin` correcto e
  `Idempotency-Key`; si `VENTERO_MFA_SECRET` está configurado, exige TOTP
  (`X-MFA-Code`).
- Sin las tres variables `DISCORD_*`, `devAdminEnabled()` permite auto-login
  admin local en desarrollo y omite MFA en ese modo. Con `APP_ENV=production`
  (o `NODE_ENV=production` si `APP_ENV` no está definido) el fallback está
  deshabilitado. Con Discord configurado, MFA sin secreto falla cerrado (503).

## Consecuencias

- Producción sin credenciales Discord no tiene auto-admin: el login falla
  cerrado. El fallback local sigue siendo solo para desarrollo.
- Las pruebas pueden cubrir gates sin contactar Discord.
