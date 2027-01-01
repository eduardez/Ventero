# Reporte MVP — Ventero (cervantes-compute)

Fecha: 2026-12-31.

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

## Verificación local

- `bun run check`: 973 archivos, 0 errores, 0 warnings (SvelteKit).
- `bun run lint:types`: `tsc --noEmit` sin errores.
- `bun run test`: 18 archivos, 87 tests (dominio, scheduler, admisión, nodos,
  simulación, Discord/OAuth offline).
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

Ver `docs/limitations.md`. Riesgos principales: sesiones en memoria, auto-admin
solo-dev (falla cerrado en producción), OAuth/GitHub/ClearML reales no
contactados, Discord DEV sin piloto ni configuración de producción, simulación
solo-dev y ausencia de suite E2E Playwright versionada. El chart Helm no
inyecta variables de interacciones, no tiene egress HTTPS a Discord y
`/api/v1/discord/health` reporta `production_ready: false`.

## Seguridad

Ver `SECURITY.md` y `docs/threat-model.md`. Tests de seguridad de la suite:
RBAC/capabilities, MFA, origen, revocación de nodos, gates de simulación.
