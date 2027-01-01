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
    SCHED[Scheduler determinista + pg-boss runtime]
    SIM[Simulación explícita dev]
    NODES[Servicio de nodos mTLS]
  end
  PG[(PostgreSQL)]
  CLEARML[ClearML OSS]
  AGENT[Maritornes agent]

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
  AGENT -- mTLS --> API
```

## Principios

- **PostgreSQL como verdad**: jobs, reviews, intentos, reservas, configuración
  versionada, auditoría y métricas viven en Postgres. ClearML solo se consulta o
  se usa para encolar/parar tareas.
- **Fail-closed**: sin sesión válida → 401; sin capability → 403; ClearML sin
  configurar o caído en modo real → 503 y el job no pasa a `QUEUED`.
  Discord caído ⇒ operaciones privilegiadas denegadas (`X-Discord-User-ID` jamás
  autentica).
- **Máquina de estados única** en `src/lib/schemas/domain.ts`; toda transición
  pasa por `canTransition`/`transitionJob`.
- **Scheduler determinista** por política pura (`scheduler/policy.ts`): cuota,
  BF16/VRAM, trust placement, estado `AVAILABLE`, anti-monopolio y antigüedad.
- **Simulación explícita**: `SIMULATION_MODE=true` solo en desarrollo; en
  producción se rechaza. Sirve para demos y pruebas sin ClearML ni red externa.

## Flujo de un job

```mermaid
stateDiagram-v2
  [*] --> VALIDATING: POST /api/v1/jobs
  VALIDATING --> PENDING_REVIEW: validate
  PENDING_REVIEW --> APPROVED: approve
  APPROVED --> WAITING_FOR_RESOURCES: dispatch (reserva)
  WAITING_FOR_RESOURCES --> QUEUED: task ClearML/sim encolada
  QUEUED --> STARTING --> RUNNING
  RUNNING --> COMPLETED
  RUNNING --> FAILED
  QUEUED --> TIMED_OUT
  RUNNING --> CANCELLING --> CANCELLED
```

## Despliegue

- `Dockerfile`: build multi-stage Bun → runtime Node alpine con `adapter-node`.
- `deploy/compose/docker-compose.yml`: stack dev (Postgres + app) con
  `SIMULATION_MODE=true`.
- `deploy/helm/cervantes-compute/`: preparación de chart para K3s; no aplicar sin
  autorización. `values.yaml` fija `SIMULATION_MODE: "false"` en producción.
- Nodos Maritornes: alta por código de enrollment, certificados firmados por CA
  interna y API `/api/v1/node/*` autenticada por mTLS.
