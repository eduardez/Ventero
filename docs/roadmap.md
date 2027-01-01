# Roadmap MVP — Ventero

Estados: `[x]` implementado y verificado localmente, `[ ]` pendiente.

## P0 — Núcleo operativo

- [x] Auth/RBAC fail-closed y sesiones (`src/lib/server/auth/`).
- [x] Máquina de estados de jobs y transiciones únicas (`src/lib/schemas/domain.ts`).
- [x] Inventario de workers y política de scheduling determinista.
- [x] Flujo crear → validar → revisar → aprobar → dispatch → ejecutar (ClearML o simulación explícita).
- [x] Reservas, liberación, cancelación, retry, clone y reconciliación local; polling ClearML `tasks.get_by_id` para jobs abiertos cuando hay credenciales.
- [x] Logs JSON/SSE, timeline de eventos, intentos, métricas y artefactos.
- [x] Configuración versionada con historial, confirmación de claves críticas y rollback.
- [x] Auditoría consultable con filtros.
- [x] API de nodos Maritornes, enrollment, revocación y UI de enroll/nodes.
- [x] Simulación determinista solo-dev (`SIMULATION_MODE`).
- [x] Scheduler/reconciler pg-boss registrado en `init`.
- [x] Contratos OpenAPI/JSON Schema, docs, ADRs, CI y ejemplos.

## P1 — Endurecimiento y operación

- [ ] Sesiones persistentes en PostgreSQL (hoy en memoria, un proceso).
- [x] OAuth2 Discord y mapeo de roles por guild implementados y probados offline en DEV; interacciones/registro solo DEV. Falta piloto real y política de producción.
- [ ] Integración GitHub App para resolver commit/ref reales (adaptador pendiente).
- [ ] Política y ADR de producción para Discord (interacciones, canales, roles, secretos, egress HTTPS, plantillas `official` y dispatch real).
- [ ] MFA TOTP obligatoria en producción con `VENTERO_MFA_SECRET`.
- [ ] Worker discovery contra ClearML en producción con tolerancia a fallos y backoff.
- [ ] Cuotas por usuario persistidas y aplicadas en admisión.
- [ ] Paginación/filtros server-side adicionales en jobs/audit.
- [ ] Tests E2E Playwright con navegador (hoy smoke manual y tests de API/dominio).

## P2 — Escala

- [ ] Multi-replica con sesiones compartidas y reconciliador con líder/lease.
- [ ] Métricas Prometheus propias y alertas.
- [ ] Ingesta de métricas ClearML completa (series históricas).
