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
  admin local y omite MFA en ese modo. Con Discord configurado, MFA sin secreto
  falla cerrado (503).

## Consecuencias

- Producción sin credenciales Discord queda en modo auto-admin; debe considerarse
  riesgo operativo y mantenerse fuera de exposición pública (ver `docs/limitations.md`).
- Las pruebas pueden cubrir gates sin contactar Discord.
