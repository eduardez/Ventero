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
- `POST /api/v1/discord/runs/{id}/replay` (replay de entregas fallidas de un PR
  run y liberación de un dispatch ambiguo) exige `config:write`, MFA TOTP
  (`requireAdminMfa`) y mismo origen (`requireSameOrigin`), igual que los gates
  de lanzamiento admin. Nunca arranca cómputo por sí mismo.

## Consecuencias

- Cualquier entorno sin credenciales Discord falla cerrado en login y
  operaciones privilegiadas.
- Las pruebas cubren gates sin contactar Discord.
