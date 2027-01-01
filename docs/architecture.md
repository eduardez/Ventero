# Arquitectura — Ventero (cervantes-compute)

Ventero es el plano de control administrativo de experimentos ML sobre GPUs
aportadas por miembros de CervantesLabs. PostgreSQL es la fuente de verdad;
ClearML es el backend de ejecución (nunca la fuente de verdad).

## Vista de componentes

```mermaid
flowchart LR
  subgraph Browser
    UI[SvelteKit Dashboard]
  end
  subgraph Ventero["Ventero (SvelteKit + Bun/Node)"]
    API[API /api/v1]
    AUTH[Auth/RBAC + sesión]
    JOBS[Jobs service + estado]
    SCHED[Runtime pg-boss + reconciliación; política local solo simulación]
    SIM[Simulación explícita dev]
    NODES[Servicio de nodos mTLS]
    RUNS[Runs service + worker]
    GH[GitHub App client]
    WORKERS[Worker discovery ClearML]
  end
  PG[(PostgreSQL)]
  CLEARML[ClearML OSS]
  AGENT[Nodo Maritornes: identidad/inventario]
  GITHUB[GitHub API]

  UI --> API
  API --> AUTH
  API --> JOBS
  JOBS --> SCHED
  JOBS --> SIM
  JOBS --> CLEARML
  JOBS --> PG
  SCHED --> PG
  SCHED --> CLEARML
  SIM --> PG
  API --> NODES
  NODES --> PG
  API --> RUNS
  RUNS --> GH
  GH --> GITHUB
  RUNS --> PG
  RUNS --> CLEARML
  SCHED --> RUNS
  SCHED --> WORKERS
  WORKERS --> CLEARML
  WORKERS --> PG
  AGENT -- mTLS --> API
```

## Principios

- **PostgreSQL como verdad**: jobs, reviews, intentos, configuración versionada,
  auditoría y métricas viven en Postgres; las tablas históricas de reservas se
  conservan para auditoría. ClearML se consulta o se usa para encolar/parar
  tareas y decide la asignación.
- **Fail-closed**: sin sesión válida → 401; sin capability → 403; ClearML sin
  configurar o caído en modo real → 503 y el job no pasa a `QUEUED`.
  Discord caído ⇒ operaciones privilegiadas denegadas (`X-Discord-User-ID` jamás
  autentica).
- **Máquina de estados única** en `src/lib/schemas/domain.ts`; toda transición
  pasa por `canTransition`/`transitionJob`.
- **ClearML programa y asigna**: ClearML es el único scheduler y asignador de
  trabajos; Ventero encola la tarea, hace polling de su estado y observa
  worker/cola/GPU como evidencia (nunca elige worker ni ofrece trabajo a nodos).
  La política pura de `scheduler/policy.ts` solo decide colocación local para
  la simulación DEV explícita. El antiguo flujo offer/claim/lease (`/node/claim`,
  `/attempts/{id}/start|lease`) está retirado; sus tablas y filas históricas se
  conservan para auditoría.
- **Simulación explícita**: `SIMULATION_MODE=true` solo en desarrollo; en
  producción se rechaza. Sirve para demos y pruebas sin ClearML ni red externa.
- **Runs de PR** (`src/lib/server/runs/`): un `/ventero run pr:<ref>` admitido
  por política aprobada crea un `runs` con un solo activo por PR, artefacto de
  procedencia (`run_artifacts`), evento append-only (`run_events`), intención de
  despacho (`run_dispatch_intents`, persistida antes de crear/encolar en ClearML
  y reconciliable por `attempt_marker`) y outbox de notificaciones
  (`run_deliveries`: hilo de Discord + comentario en el PR vía GitHub App). El
  worker `runLoopOnce()` drena `run_deliveries` con reintentos y lease; el
  despacho real sigue tras `VENTERO_RUNS_DISPATCH_ENABLED`.
  `finalizeRun` es idempotente y produce exactamente un lote terminal; el
  drenaje renderiza cada entrega con el estado de su propio evento y suprime
  terminales repetidos (nonces cortos y distintos). La reconciliación recupera
  intents ambiguos (bind único por `attempt_marker` con el estado remoto real,
  nunca re-encola a ciegas), repara runs huérfanos vía `finalizeRun` y libera
  intents por operador de forma idempotente. Las métricas se ingieren con
  `readValidatedTaskMetrics` (escalares → fallback estricto JSON
  `sandbox-smoke-v1` con validación de etiquetas, procedencia y límites; el
  fallo de transporte se distingue de la ausencia de evidencia y nunca
  bloquea el estado). El ingreso por Discord pasa exclusivamente por el
  endpoint firmado Ed25519 (`/api/v1/discord/interactions`), verificado sobre
  el cuerpo crudo antes de parsear JSON.
- **Nodos Maritornes** (`/api/v1/node/*`): solo enrollment, heartbeat,
  inventario, renovación de certificado y `reconcile` de solo lectura. Maritornes
  instala y supervisa el subproceso ClearML Agent bajo consentimiento y política
  local; no recibe ofertas ni ejecuta claims. `reconcileNode` devuelve
  `scheduler: "clearml"`, `action_required: "none"` o `"reconcile_local_clearml_agent"`
  si existe un intento histórico abierto.
- **Descubrimiento de workers**: `syncClearmlWorkers()`
  (`src/lib/server/workers/inventory.ts` + `src/lib/server/clearml/workers.ts`)
  sincroniza workers ClearML al inventario local de forma idempotente y conserva
  los estados de política locales (`PAUSED`/`DRAINING`/`QUARANTINED`/
  `PENDING_APPROVAL`); lo invoca el handler pg-boss `ventero.worker-discovery`.

## Flujo de un job

```mermaid
stateDiagram-v2
  [*] --> VALIDATING: POST /api/v1/jobs
  VALIDATING --> PENDING_REVIEW: validate
  PENDING_REVIEW --> APPROVED: approve
  APPROVED --> WAITING_FOR_RESOURCES: dispatch
  WAITING_FOR_RESOURCES --> QUEUED: task ClearML/sim encolada
  QUEUED --> STARTING --> RUNNING
  RUNNING --> COMPLETED
  RUNNING --> FAILED
  WAITING_FOR_RESOURCES --> TIMED_OUT
  QUEUED --> TIMED_OUT
  STARTING --> CANCELLING
  RUNNING --> CANCELLING --> CANCELLED
```

Todas las transiciones viven en `JOB_TRANSITIONS` (`src/lib/schemas/domain.ts`);
las dos incorporaciones recientes son `WAITING_FOR_RESOURCES → TIMED_OUT` y
`STARTING → CANCELLING`.

## Polling de ClearML

`reconcileClearMlTasks()` (`src/lib/server/scheduler/runtime.ts`) consulta
`tasks.get_by_id` para cada fila de `clearml_sync` cuyo intento siga abierto y
el job local esté en `QUEUED|STARTING|RUNNING|CANCELLING`, excluyendo jobs de PR
runs (esos los reconcilia `runs/service.ts`). Mapea el estado con
`mapClearMlTaskStatus` + `clearmlTransitionPath`:

- **Completado rápido**: una sola pasada puede recorrer `QUEUED → STARTING →
RUNNING → COMPLETED`; el intento pasa a `FINISHED` y `clearml_sync` a
  `terminal`.
- **Cancelación**: con el job en `CANCELLING`, un `stopped` remoto mapea a
  `CANCELLED`; si llega `completed` mientras se cancela, el estado local legal
  es `CANCELLED`. Un estado terminal sin transición legal deja el job intacto,
  marca `clearml_sync` como `terminal` y registra `scheduler.clearml_unmapped`.
- **Asignación observada**: `observeTaskAssignment()` registra un único evento
  `job.clearml_observed` por tarea/worker/cola con worker remoto, worker local
  emparejado por `workers.clearml_id` o nombre, cola y evidencia GPU de
  `gpuEvidenceForTask`. Nunca escribe una asignación decidida por Ventero.
- **Sin duplicados**: solo se emiten eventos y transiciones si el estado local
  cambia; reintentos, reinicios y pasadas repetidas son idempotentes. Errores de
  red dejan el estado intacto para el siguiente poll.

## Datos

Tablas en `src/lib/db/schema.ts`: `principals`, `workers`, `jobs`,
`job_attempts`, `job_events`, `reviews`, `config_revisions`, `audit_events`,
`resource_reservations`, `usage_accounting`, `quota_policies`,
`artifact_references`, `clearml_sync`, `node_credentials`, `enroll_sessions`,
`template_versions`, `metric_events`, `outbox`, `discord_interactions`,
`discord_components`, `discord_submissions`, `discord_guild_registrations`,
`discord_command_registry`, y para PR runs `run_artifacts`, `runs`,
`run_events`, `run_deliveries`, `run_dispatch_intents` más la secuencia
`run_display_seq`. Añadidas en migraciones `0005`/`0006`.

## Despliegue

- `Dockerfile`: build multi-stage Bun → runtime Node alpine con `adapter-node`.
- `deploy/compose/docker-compose.yml`: stack dev (Postgres + app) con
  `SIMULATION_MODE=true`.
- `deploy/helm/cervantes-compute/`: preparación de chart para K3s; no aplicar sin
  autorización. `values.yaml` fija `SIMULATION_MODE: "false"` en producción.
- Nodos Maritornes: alta por código de enrollment, certificados firmados por CA
  interna y API `/api/v1/node/*` autenticada por mTLS (enrollment, heartbeat,
  inventario, `reconcile` y renovación; sin claim/oferta/lease).
