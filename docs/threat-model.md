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
  una tarea por intento solo tras validación/transición válida, con intención de
  despacho persistida y reconciliación por `attempt_marker`. ClearML decide la
  asignación; Ventero no reserva workers.
- **Nodo → API**: mTLS con certificados emitidos por CA interna, validación de
  huella contra `node_credentials`, revocación local independiente de Cloudflare.
- **Proceso → PostgreSQL**: única fuente de verdad; transacciones para admisión
  y dispatch.

## Amenazas principales y mitigaciones

| Amenaza | Mitigación |
|---|---|
| Suplantación por cabecera `X-Discord-User-ID` | Jamás autentica; solo sesión firmada |
| Dispatch sin ClearML configurado | 503 fail-closed (salvo simulación dev explícita) |
| Intento ambiguo tras caída o respuesta perdida | Intención persistida en `run_dispatch_intents`; reconciliador consulta estado real y no reencola a ciegas |
| Job duplicado por reintento de red | `Idempotency-Key` único por job con hash de payload |
| Nodo revocado sigue operando | Revocación en `node_credentials` ⇒ 401 en siguiente petición |
| Escalada de privilegios | `ROLE_CAPABILITIES` central; `jobs:launch:admin` solo admin |
| Simulación accidental en producción | `APP_ENV=production` + `SIMULATION_MODE=true` rechazado al iniciar |
| Acceso sin OAuth2 | No existe auto-admin ni fallback de desarrollo; sin sesión válida las rutas protegidas fallan cerrado |
| Interacciones Discord en producción | `discordBotConfig()`/`discordRegistrationAllowlist()` exigen `APP_ENV=development`; sumisiones exigen simulación; `production_ready: false` |

## Riesgos aceptados en MVP

- Aislamiento Docker insuficiente para código de terceros; perfiles altos
  requieren revisión humana (`docs/limitations.md`). El contenedor gestionado
  por ClearML conserva red, `clearml.conf` montado y rootfs escribible; solo el
  control CUDA directo se validó con `--network=none --read-only`.
- ClearML OSS 2.0 no ofrece RBAC por cola: credenciales del agente pueden leer
  tareas ajenas; riesgo abierto en ADR-0012.
- Sesiones en memoria si hay más de una réplica.
- Sin fallback de autenticación: la falta de OAuth2 o de sesión falla cerrado
  en todos los entornos.
