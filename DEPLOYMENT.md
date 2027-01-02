# Deployment

The canonical, single-source deployment manual for the whole CervantesLabs
2.0 platform (Cloudflare, ADAM/K3s, Ventero, Maritornes, Discord, GitHub,
secrets, backup/rollback, health) lives in the infra repository:

**`cervanteslabs/infra` → `DEPLOYMENT.md`**

That file is the authority; per-component detail stays in each repo
(`deploy/helm/cervantes-compute/values.example.yaml` here,
`docs/releases.md` in Maritornes). Do not duplicate the sequence here.

Re-run the E2E integration suite after any deploy that touches node auth or
dispatch: `E2E_LAB_E2E=true bun workspace/scripts/rfc9421-e2e.mjs` from the
workspace root (see `workspace/E2E-ACCEPTANCE-REPORT.md` in the local
workspace for the acceptance matrix of 2027-01-02).
