# ADR-0001 — PostgreSQL como fuente de verdad

Estado: aceptado.

## Contexto

Ventero coordina jobs, reservas, revisión, configuración y auditoría sobre GPUs
aportadas. ClearML ya existe como backend de ejecución, pero no modela el
gobierno de capacidades, cuotas, confianza ni auditoría operativa del gateway.

## Decisión

PostgreSQL (Drizzle ORM) almacena jobs, intentos, eventos, reviews, reservas,
revisiones de configuración, auditoría, métricas y outbox. ClearML es solo el
backend de ejecución; si cae o no está configurado, el dispatch falla cerrado.

## Consecuencias

- Consultas operativas y dashboard no dependen de ClearML.
- El reconciliador puede detectar reservas/intentos caducados aunque ClearML no
  responda.
- La integración ClearML se limita a crear/encolar/parar tareas y leer métricas.
