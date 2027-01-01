# Threat model — Ventero

## Activos

- Credenciales ClearML/Discord/GitHub y `SECRET_KEY`/`VENTERO_MFA_SECRET`.
- Clave y certificado de la CA interna de nodos (`MARITORNES_CA_KEY`/`CERT`).
- Jobs, manifiestos, artefactos, datos de entrenamiento y auditoría.
- Capacidad de GPU de los nodos Maritornes.

## Fronteras y controles

- **Navegador → API**: cookie de sesión `httpOnly`, RBAC por capability,
  verificación de `Origin` y `Idempotency-Key` en lanzamiento admin, TOTP si hay
  secreto configurado.
- **API → ClearML**: credenciales técnicas por entorno; dispatch fail-closed;
  nunca se encola sin reserva previa y transición válida.
- **Nodo → API**: mTLS con certificados emitidos por CA interna, validación de
  huella contra `node_credentials`, revocación local independiente de Cloudflare.
- **Proceso → PostgreSQL**: única fuente de verdad; transacciones para admisión
  y dispatch.

## Amenazas principales y mitigaciones

| Amenaza | Mitigación |
|---|---|
| Suplantación por cabecera `X-Discord-User-ID` | Jamás autentica; solo sesión firmada |
| Dispatch sin ClearML configurado | 503 fail-closed (salvo simulación dev explícita) |
| Reserva huérfana tras caída | Reconciliador libera reservas caducadas y marca intentos abandonados |
| Job duplicado por reintento de red | `Idempotency-Key` único por job con hash de payload |
| Nodo revocado sigue operando | Revocación en `node_credentials` ⇒ 401 en siguiente petición |
| Escalada de privilegios | `ROLE_CAPABILITIES` central; `jobs:launch:admin` solo admin |
| Simulación accidental en producción | `APP_ENV=production` + `SIMULATION_MODE=true` rechazado al iniciar |
| Auto-admin accidental en producción | `devAdminEnabled()` exige entorno no production; producción sin OAuth falla cerrado |
| Interacciones Discord en producción | `discordBotConfig()`/`discordRegistrationAllowlist()` exigen `APP_ENV=development`; sumisiones exigen simulación; `production_ready: false` |

## Riesgos aceptados en MVP

- Aislamiento Docker insuficiente para código de terceros; perfiles altos
  requieren revisión humana (`docs/limitations.md`).
- Sesiones en memoria si hay más de una réplica.
- Auto-admin local solo en desarrollo cuando faltan credenciales Discord; en
  producción está deshabilitado y la falta de OAuth falla cerrado.
