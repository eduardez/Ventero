# Security - Ventero (cervantes-compute)

## Reporting

Use the Security Advisories tab in the GitHub repository. Do not open public
issues for vulnerabilities.

## MVP scope

- The MVP includes ClearML REST adapters, Discord OAuth2, signed DEV Discord
  interactions, and a deterministic scheduler; it does not run real training
  jobs without authorization.
- ClearML/Discord/GitHub credentials are referenced as external secrets
  (Helm/environment); never commit their values. Production Discord
  interactions are disabled until a pilot ADR and production policy exist.

## Known isolation limits

Docker container isolation **is not sufficient** for unreviewed third-party
code. `examples/` and high-trust profiles require human review; see
`docs/threat-model.md` and `docs/limitations.md`.

## Secrets

- Bootstrap through environment variables: `SECRET_KEY`,
  `CLEARML_API_ACCESS_KEY/SECRET`, `DISCORD_CLIENT_ID/SECRET`,
  `DISCORD_BOT_TOKEN`, `DISCORD_PUBLIC_KEY`, `DISCORD_ALLOWED_CHANNEL_IDS`,
  `DISCORD_ROLE_ADMIN/REVIEWER/RESEARCHER`, `GITHUB_APP_*`; names and refs only.
- `values-secret*`, `.env`, `.env_text`, and `*.admin-credentials` are
  gitignored; never print or commit secret values.
- CI runs `check`, `lint:types`, `test`, and `build` on every push/PR;
  `gitleaks` is not configured yet.
