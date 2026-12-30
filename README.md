# Ventero — cervantes-compute MVP

Plataforma privada de gestión y ejecución de experimentos ML sobre GPUs
aportadas por miembros de CervantesLabs. Panel web administrativo primero;
integración con ClearML OSS existente (namespace `clearml`, chart 7.15.0,
Server 2.0) vía SDK/API — sin reinstalar ni tocar el despliegue.

Estado: MVP en modo simulación. Ver `docs/report-mvp.md`.

## Estructura

| ruta | contenido |
|---|---|
| `backend/` | API FastAPI (uv, Python 3.12), dominio, adapters, scheduler |
| `frontend/` | SvelteKit + Svelte 5 + TS strict + Tailwind + TanStack Query |
| `contracts/` | OpenAPI exportada y JSON Schema del manifiesto `cervantes.yaml` |
| `configs/` | catálogos de ejemplo (runtimes, workers, políticas Minigolfo) |
| `deploy/helm/` | chart `cervantes-compute` (preparación; **no aplicar** sin autorización) |
| `deploy/compose/` | stack dev: postgres + backend (sim) + frontend |
| `examples/` | trabajos de ejemplo (smoke GPU, entrenamiento PyTorch) |
| `docs/` | arquitectura, ADRs, guías, threat model, informe MVP |
| `scripts/` | utilidades (generación de cliente TS desde OpenAPI) |

## Desarrollo local

Requisitos: `uv`, `pnpm`, Docker (para postgres de dev y tests de
integración; contingencia SQLite en `docs/report-mvp.md`).

```bash
make setup   # uv sync + pnpm install
make dev     # docker compose up (modo SIMULATION) -> http://localhost:5173
```

Backend suelto: `cd backend && uv run uvicorn cervantes_compute.app:app`.
Tests: `cd backend && uv run pytest`.

## Reglas

- No tocar el cluster K3s, ClearML, Docker daemon, SELinux, credenciales
  reales, Discord real ni entrenamientos reales sin autorización expresa.
- Sin commit/push salvo autorización del responsable.
- Idiomas: docs/comentarios inglés en código, docs repo español, UI inglés.

Ver `AGENTS.md`, `CONTRIBUTING.md`, `SECURITY.md`, `docs/`.
