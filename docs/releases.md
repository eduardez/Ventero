# Guía de releases — Ventero (cervantes-compute)

> Publicar no despliega. Ningún workflow de este repositorio ejecuta `kubectl`,
> `helm install` ni `helm upgrade`. El despliegue sigue siendo una acción manual
> del responsable (ver `docs/deployment-guide.md`).

## Mecanismo

Tags SemVer manuales (`vX.Y.Z`) creados por el responsable, con preparación
asistida por script:

| Pieza | Papel |
| --- | --- |
| `scripts/release-prepare.mjs` (Bun, sin dependencias externas) | Lee los Conventional Commits desde el último tag, calcula el salto (`major`/`minor`/`patch`), actualiza `package.json`, `deploy/helm/cervantes-compute/Chart.yaml` (`version` y `appVersion`) y `CHANGELOG.md`, y crea el commit + tag anotado. |
| `.github/workflows/prepare-release.yml` (`workflow_dispatch`) | Ejecuta el script con `--no-commit`, publica la rama `release/vX.Y.Z` y abre un PR. No crea tags ni releases. |
| `.github/workflows/release.yml` (`on: push tags v*`) | Verifica (checks + auditoría), construye y publica la imagen en GHCR, genera SBOM, atestigua procedencia y crea la GitHub Release. |
| `.github/workflows/ci.yml` | Checks de PR/push, `gitleaks`, `bun audit --audit-level=high`, Helm lint/template y validación del título de PR (Conventional Commits). |

### Por qué este mecanismo y no release-please / changesets

- Sin servicio externo ni app de terceros: el único requisito es el propio
  repositorio y el `GITHUB_TOKEN` estándar.
- Operado por el dueño: la tool crea tags y PRs automáticos con sus propias
  convenciones; aquí el responsable revisa el PR de versión, fusiona y empuja
  el tag a mano. Menos piezas que mantener y sin ciclos de release.
- El cálculo del siguiente versionado es explícito y auditable en el PR
  (`chore(release): vX.Y.Z`), y `--dry-run` muestra el diff completo sin tocar
  archivos.
- `changesets` está orientado a paquetes/publicaciones npm; Ventero es una app
  privada con imagen de contenedor y charts.

## Reglas de versionado

- `0.x`: un cambio incompatible (`!` o `BREAKING CHANGE:`) sube `minor`; no se
  promete estabilidad de API antes de `1.0.0`.
- `feat`: sube `minor`. `fix`/resto de tipos convencionales: sube `patch`.
- Los tipos aceptados en títulos de PR: `feat`, `fix`, `docs`, `chore`, `ci`,
  `build`, `test`, `perf`, `refactor`, `style`, `revert`.
- Prereleases: tags con sufijo `-rc` o `-beta` (p. ej. `v0.2.0-rc.1`) generan
  GitHub Release marcada como *prerelease*. Las notas reutilizan la sección
  `## [0.2.0]` del `CHANGELOG.md`.

## Flujo de una release

1. (Opcional) `Actions → Prepare Release → Run workflow` con `patch|minor|major`.
   El workflow abre un PR `chore(release): vX.Y.Z` con la versión y la sección
   nueva de `CHANGELOG.md`. Revisar y fusionar.
2. Crear el tag anotado desde `main` actualizado:
   `git tag -a vX.Y.Z -m "release vX.Y.Z" && git push origin vX.Y.Z`.
   Alternativa local: `bun scripts/release-prepare.mjs` (commit + tag) o
   `bun scripts/release-prepare.mjs --tag-only` tras fusionar el PR.
3. El push del tag dispara `release.yml`: checks, imagen
   `ghcr.io/eduardez/cervantes-compute:vX.Y.Z` y `:sha-<short>`, atestación de
   procedencia (OIDC, `push-to-registry`), SBOM SPDX y GitHub Release con
   `sbom.spdx.json` + `digest.txt` (digest `sha256:...` de la imagen).

Publicar una release (tag, imagen o release de GitHub) nunca vuelve a disparar
`release.yml` ni ningún despliegue: la única entrada de `release.yml` es
`push: tags: v*`, y ningún workflow contiene pasos de despliegue.

## Script: opciones

```bash
bun scripts/release-prepare.mjs --dry-run            # plan + diff, no escribe
bun scripts/release-prepare.mjs --dry-run --level minor --since v0.1.0
bun scripts/release-prepare.mjs                       # escribe, commitea, tag
bun scripts/release-prepare.mjs --no-commit           # solo archivos (PR CI)
bun scripts/release-prepare.mjs --tag-only            # tag del package.json actual
bun scripts/release-prepare.mjs --notes 0.2.0         # sección para release notes
```

Funciona offline; solo usa `git` y el sistema de archivos.

## Permisos y cadena de suministro

- `ci.yml`: `contents: read` a nivel de workflow; `pr-title` añade
  `pull-requests: read`. Todos los `uses:` fijados por SHA de commit.
- `release.yml`: `contents: write`, `packages: write`, `id-token: write`,
  `attestations: write` (solo el job de release). Sin secretos propios: usa
  `GITHUB_TOKEN`.
- `prepare-release.yml`: `contents: write`, `pull-requests: write`.
- Escaneo de secretos: `gitleaks` con allowlist versionada (`.gitleaks.toml`)
  limitada a IDs falsos de tests y vectores públicos RFC 9421. Se eligió sobre
  TruffleHog porque la allowlist TOML queda auditable en revisión y no descarga
  contenedores. La licencia de `gitleaks-action` solo aplica a repos de
  organización; este repositorio es de cuenta personal.
- Dependencias: `bun audit --audit-level=high` en CI y release, más
  `.github/dependabot.yml` semanal para `bun` y `github-actions`.
- Nota: los PRs abiertos por `prepare-release.yml` usan `GITHUB_TOKEN`, por lo
  que GitHub no ejecuta `ci.yml` sobre ellos; verificar el PR localmente o
  cerrar/reabrir para lanzar CI antes de fusionar.
