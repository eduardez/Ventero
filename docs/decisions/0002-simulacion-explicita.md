# ADR-0002 — Backend de simulación explícito para desarrollo

Estado: aceptado.

## Contexto

El MVP debe poder demostrarse y probarse end-to-end sin red externa ni ClearML
real. Un fallback silencioso cuando falta configuración ocultaría errores y
violaría fail-closed.

## Decisión

`SIMULATION_MODE=true` activa un backend determinista local
(`src/lib/server/simulation.ts`) que simula la colocación local para DEV,
crea un intento
`backend='simulation'`, progresa `QUEUED → STARTING → RUNNING → COMPLETED`
(o `FAILED`/`TIMED_OUT` según `manifest.params`), escribe logs, métricas,
artefactos y outbox. Con `SIMULATION_MODE` desactivado, la ausencia de ClearML
sigue devolviendo 503.

`APP_ENV=production` + `SIMULATION_MODE=true` se rechaza al arrancar (`init`).

## Consecuencias

- Tests y demos no tocan red externa.
- La UI muestra intentos `backend='simulation'`, claramente distinguibles de
  ClearML.
- Producción no puede habilitar simulación accidentalmente.
