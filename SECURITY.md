# Seguridad — Ventero (cervantes-compute)

## Reporte

Usa la pestaña de Security Advisories del repositorio GitHub privado.
No abras issues públicos para vulnerabilidades.

## Alcance del MVP

- Todo el circuito P0 corre en **modo simulación** (`SIMULATION_MODE=true`):
  sin GPUs reales, sin ClearML real, sin Discord real, sin GitHub real.
- Las credenciales ClearML/Discord/GitHub se referencian como secretos
  externos (Helm/entorno); nunca se commitean valores.

## Límites de aislamiento conocidos

El aislamiento por contenedor Docker **no es suficiente** para código de
terceros sin revisar. `examples/` y perfiles de confianza altos requieren
revisión humana; ver `docs/threat-model.md` y `docs/limitations.md`.

## Secretos

- Bootstrap por entorno: `SECRET_KEY`, `CLEARML_API_ACCESS_KEY/SECRET`,
  `DISCORD_CLIENT_ID/SECRET`, `GITHUB_APP_*` — solo nombres/refs.
- `values-secret*`, `.env`, `*.admin-credentials` están gitignored.
- CI corre `gitleaks` en cada push.
