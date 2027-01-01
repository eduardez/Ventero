# Example - PyTorch training

Training manifest with an approved dataset and declared BF16/VRAM.

```json
{
  "repo": "https://github.com/QuijoteResearch/parametro-golfo",
  "ref": "main",
  "manifest": {
    "version": 1,
    "kind": "training",
    "image": "pytorch-2-7-cuda12",
    "entrypoint": "train.py",
    "dataset": "minigolfo-es-v1",
    "params": {
      "epochs": 3,
      "vram_gb_required": 12,
      "needs_bf16": true
    },
    "resources": { "cpu": 8, "ram_gb": 32, "gpu": 1 },
    "max_runtime_minutes": 240
  }
}
```

Placement requires an `AVAILABLE` worker with sufficient BF16 and VRAM and a
compatible trust profile; under simulation it produces deterministic series for
`loss`, `val_loss`, and `accuracy`.

Files: `cervantes.yaml` (v1 manifest with checkpoints/outputs) and `train.py`
(minimal loop that writes `metrics.json`).
