# Reporte MVP — Ventero (cervantes-compute)

Fecha original: 2026-12-31. Revisión de integración: 2027-01-02.

## Revisión 2027-01-02 — integración ClearML

- ClearML es scheduler/gestor de colas/asignador; Ventero valida, persiste la
  intención, encola la tarea del perfil revisado, consulta estado y publica;
  no reserva workers ni elige GPU.
- Maritornes instala, configura y supervisa `clearml-agent` como subproceso;
  consentimiento, inventario y heartbeat con Ventero.
- Verificado en cadena real de laboratorio (Israfel, GTX 1050, ClearML real,
  GitHub App real): V-1187 y V-1188, una tarea ClearML por intento, CUDA por
  UUID, comentario PR único y `eval_loss 4.72776460647583` validado.
- Suite local: 28 archivos / 135 tests; CI de `main` `0392114` verde.
- Riesgos abiertos: contenedor gestionado por ClearML conserva red,
  `clearml.conf` y rootfs escribible; ClearML OSS sin RBAC por cola; Discord
  real no ejercido; producción cerrada.

## Alcance entregado

- Dashboard operativo completo en SvelteKit: overview, workers, jobs (+ wizard y
  detalle con logs SSE/métricas/artefactos), queues, nodes, enroll,
  integrations, settings, users, audit y playground.
- API `/api/v1` con RBAC fail-closed, máquina de estados, admisión idempotente,
  revisions de configuración con rollback, auditoría, métricas, artefactos y
  APIs de nodos con mTLS.
- Backend de ejecución ClearML fail-closed y backend de simulación explícito
  solo para desarrollo.
- Scheduler/reconciler pg-boss con handlers registrados en `init`.
- Contratos (`contracts/openapi/openapi.json`, JSON Schema), ejemplos, CI,
  documentación, ADRs e integración Discord DEV firmada (`/api/v1/discord/*` y
  `/ventero`).
- Ejecución de PRs desde Discord (anexo 01): tablas `run_artifacts`, `runs`,
  `run_events`, `run_deliveries`, `run_dispatch_intents` + secuencia
  `run_display_seq` (migraciones `0005`/`0006`); `src/lib/server/runs/`
  (parser, política de admisión, servicio, store, outbox de entregas, worker
  `runLoopOnce()`); cliente GitHub App en `src/lib/server/github/client.ts`;
  ruta `POST /api/v1/discord/runs/{id}/replay` (`config:write` + MFA +
  same-origin); subcomandos `run pr:` / `status run:` / `cancel run:` /
  `rerun run:`; despacho real solo con `VENTERO_RUNS_DISPATCH_ENABLED=true`.
- Descubrimiento de workers ClearML: `syncClearmlWorkers()` en
  `src/lib/server/workers/inventory.ts` con lectura en
  `src/lib/server/clearml/workers.ts`, handler pg-boss
  `ventero.worker-discovery`, preservando estados de política locales.
- Máquina de estados ampliada: `WAITING_FOR_RESOURCES → TIMED_OUT` y
  `STARTING → CANCELLING`.

## Verificación local

- `bun run check`: 999 archivos, 0 errores, 0 warnings (SvelteKit).
- `bun run lint:types`: `tsc --noEmit` sin errores.
- `bun run test` (histórico 2026-12-31): 24 archivos, 109 tests (dominio, scheduler, admisión, nodos,
  simulación, Discord/OAuth offline, PR runs: `run-parse`, `run-policy`,
  `runs-format`, `runs-service`, `clearml-cancel-mapping`,
  `clearml-workers`). `tests/node-db-flow.test.ts` (Postgres real) puede fallar
  de forma intermitente en la suite paralela y pasa en solitario.
- `bun run build`: build de producción con adapter-node.
- Smoke API y navegador sobre servidor local con simulación activa (sin red
  externa): wizard `/jobs/new` con `Idempotency-Key` → `PENDING_REVIEW` →
  aprobar/dispatch → `COMPLETED`, métricas y artefactos; settings con historial
  y rollback confirmado; integrations sin ClearML con tests deshabilitados;
  nodes/enroll/workers/playground; viewport móvil 390 px y tokens en oscuro.
- Revisión de navegación móvil a 390×844: rails de módulos/submenús visibles,
  `/settings` activa solo Settings (Administration inactiva), sin overflow
  horizontal, nav `z-40` bajo overlay de `Dialog` `z-50` y desktop oculta la
  nav móvil.

## Limitaciones aceptadas

Ver `docs/limitations.md`. Riesgos principales: sesiones en memoria, sin fallback
OAuth2 (falla cerrado), OAuth2/Discord real no contactados (GitHub App y ClearML
sí verificados en laboratorio; interacción Discord firmada solo offline),
Discord DEV sin piloto ni configuración de producción, simulación solo-dev y
ausencia de suite E2E Playwright versionada. El chart Helm no
inyecta variables de interacciones, no tiene egress HTTPS a Discord y
`/api/v1/discord/health` reporta `production_ready: false`.

## Seguridad

Ver `SECURITY.md` y `docs/threat-model.md`. Tests de seguridad de la suite:
RBAC/capabilities, MFA, origen, revocación de nodos, gates de simulación.
