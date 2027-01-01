# Example - GPU smoke

Minimal job to validate a node with `SIMULATION_MODE=true` or real ClearML.

```json
{
  "repo": "https://github.com/QuijoteResearch/ventero",
  "ref": "main",
  "manifest": {
    "version": 1,
    "kind": "smoke",
    "image": "pytorch-2-7-cuda12",
    "entrypoint": "train.py",
    "dataset": "synthetic-grid",
    "params": { "vram_gb_required": 4, "needs_bf16": false },
    "resources": { "cpu": 4, "ram_gb": 16, "gpu": 1 },
    "max_runtime_minutes": 10
  }
}
```

Under simulation, the job ends in `COMPLETED` (or `FAILED`/`TIMED_OUT` with
`params.simulate_fail`/`simulate_timeout`). Without simulation it requires
configured ClearML and a compatible `AVAILABLE` worker.

Files: `cervantes.yaml` (v1 manifest) and `train.py` (minimal entrypoint that
writes `metrics.json`).
