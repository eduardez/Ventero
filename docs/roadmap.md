# Roadmap MVP — Ventero

Estados: `[x]` implementado y verificado localmente, `[ ]` pendiente.

## P0 — Núcleo operativo

- [x] Auth/RBAC fail-closed y sesiones (`src/lib/server/auth/`).
- [x] Máquina de estados de jobs y transiciones únicas (`src/lib/schemas/domain.ts`).
- [x] Inventario de workers y política de colocación determinista para la simulación DEV (ClearML es el scheduler real).
- [x] Flujo crear → validar → revisar → aprobar → dispatch → ejecutar (ClearML o simulación explícita).
- [x] Reservas, liberación, cancelación, retry, clone y reconciliación local; polling ClearML `tasks.get_by_id` para jobs abiertos cuando hay credenciales.
- [x] Logs JSON/SSE, timeline de eventos, intentos, métricas y artefactos.
- [x] Configuración versionada con historial, confirmación de claves críticas y rollback.
- [x] Auditoría consultable con filtros.
- [x] API de nodos Maritornes, enrollment, revocación y UI de enroll/nodes.
- [x] Simulación determinista solo-dev (`SIMULATION_MODE`).
- [x] Scheduler/reconciler pg-boss registrado en `init`.
- [x] Contratos OpenAPI/JSON Schema, docs, ADRs, CI y ejemplos.
- [x] Ejecución de PRs vía Discord (`/ventero run pr:<ref>`, anexo 01): runs en PostgreSQL, política de admisión, un run activo por PR, outbox de entregas (hilo + comentario en PR), worker `runLoopOnce()`, replay con MFA y transiciones `WAITING_FOR_RESOURCES → TIMED_OUT` y `STARTING → CANCELLING`. Cadena real verificada en laboratorio DEV (V-1187/V-1188) con ClearML y GitHub App reales; despacho real solo con `VENTERO_RUNS_DISPATCH_ENABLED=true` y chart sin desplegar.
- [x] Descubrimiento de workers ClearML (`src/lib/server/workers/inventory.ts` + `src/lib/server/clearml/workers.ts`), idempotente y preservando estados de política locales; handler pg-boss `ventero.worker-discovery`; tests offline `tests/clearml-workers.test.ts`.

## P1 — Endurecimiento y operación

- [ ] Sesiones persistentes en PostgreSQL (hoy en memoria, un proceso).
- [x] OAuth2 Discord y mapeo de roles por guild implementados y probados offline en DEV; interacciones/registro solo DEV. Falta piloto real y política de producción.
- [x] Integración GitHub App para resolver PR/commit reales (`src/lib/server/github/client.ts`, JWT de app + token de instalación; config por `GITHUB_APP_*`). Ejercida en laboratorio DEV; sin desplegar en Helm.
- [ ] Política y ADR de producción para Discord (interacciones, canales, roles, secretos, egress HTTPS, plantillas `official` y dispatch real).
- [ ] MFA TOTP obligatoria en producción con `VENTERO_MFA_SECRET`.
- [ ] Worker discovery contra ClearML en producción: sync implementado y probado offline; falta tolerancia a fallos/backoff y habilitarlo en el chart.
- [ ] Cuotas por usuario persistidas y aplicadas en admisión.
- [ ] Paginación/filtros server-side adicionales en jobs/audit.
- [ ] Tests E2E Playwright con navegador (hoy smoke manual y tests de API/dominio).

## P2 — Escala

- [ ] Multi-replica con sesiones compartidas y reconciliador con líder/lease.
- [ ] Métricas Prometheus propias y alertas.
- [ ] Ingesta de métricas ClearML completa (series históricas).
