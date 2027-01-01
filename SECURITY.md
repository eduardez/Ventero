# Security - Ventero (cervantes-compute)

## Reporting

Use the Security Advisories tab in the private GitHub repository. Do not open
public issues for vulnerabilities.

## MVP scope

- The MVP includes ClearML REST adapters, Discord OAuth2, and a deterministic
  scheduler; it does not run real training jobs without authorization.
- ClearML/Discord/GitHub credentials are referenced as external secrets
  (Helm/environment); never commit their values.

## Known isolation limits

Docker container isolation **is not sufficient** for unreviewed third-party
code. `examples/` and high-trust profiles require human review; see
`docs/threat-model.md` and `docs/limitations.md`.

## Secrets

- Bootstrap through environment variables: `SECRET_KEY`,
  `CLEARML_API_ACCESS_KEY/SECRET`, `DISCORD_CLIENT_ID/SECRET`, `GITHUB_APP_*`;
  names and refs only.
- `values-secret*`, `.env`, and `*.admin-credentials` are gitignored.
- CI runs `check`, `lint:types`, `test`, and `build` on every push/PR;
  `gitleaks` is not configured yet.
