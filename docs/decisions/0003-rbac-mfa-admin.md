# ADR-0003 — RBAC fail-closed y MFA

Estado: aceptado.

## Contexto

Las operaciones privilegiadas (lanzar, aprobar, cancelar, gestionar nodos o
configuración) exigen capacidades explícitas. No existe autenticación implícita
en desarrollo.

## Decisión

- `ROLE_CAPABILITIES` en `src/lib/schemas/domain.ts` es la matriz única de
  capabilities.
- Lanzamiento admin exige `jobs:launch:admin`, header `Origin` correcto,
  `Idempotency-Key` y `VENTERO_MFA_SECRET` configurado con TOTP válido
  (`X-MFA-Code`). Sin secreto, falla cerrado con 503.
- No hay auto-login admin ni fallback de desarrollo. Sin sesión OAuth2 válida,
  las rutas protegidas fallan cerrado.

## Consecuencias

- Cualquier entorno sin credenciales Discord falla cerrado en login y
  operaciones privilegiadas.
- Las pruebas cubren gates sin contactar Discord.
