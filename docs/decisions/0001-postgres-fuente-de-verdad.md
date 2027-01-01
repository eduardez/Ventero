# ADR-0001 — PostgreSQL como fuente de verdad

Estado: aceptado.

## Contexto

Ventero coordina jobs, revisión, configuración y auditoría sobre GPUs
aportadas. ClearML gestiona colas, asignación y ejecución, pero no modela el
gobierno de capacidades, cuotas, confianza ni auditoría operativa del gateway.

## Decisión

PostgreSQL (Drizzle ORM) almacena jobs, intentos, eventos, reviews, revisiones
de configuración, auditoría, métricas, outbox y el subsistema de PR runs:
`run_artifacts`, `runs`, `run_events`, `run_deliveries`,
`run_dispatch_intents` y la secuencia `run_display_seq` (IDs `V-1042`+). Las
tablas históricas de reservas se conservan para auditoría; el flujo vigente no
reserva workers. ClearML es el scheduler y backend de ejecución; si cae o no
está configurado, el dispatch falla cerrado.

## Consecuencias

- Consultas operativas y dashboard no dependen de ClearML.
- El reconciliador puede detectar intentos ambiguos aunque ClearML no responda,
  sin reencolar a ciegas.
- La integración ClearML crea/encola/para tareas, consulta su estado y lee
  métricas validadas; la asignación de worker es de ClearML.
- Los runs de PR (ejecuciones disparadas desde GitHub/Discord) y sus entregas e
  intenciones de despacho también viven en PostgreSQL; una intención de despacho
  se persiste antes de crear/encolar en ClearML para reconciliar respuestas
  perdidas por `attempt_marker`, nunca reencolando a ciegas.
