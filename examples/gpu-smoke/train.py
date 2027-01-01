"""Minimal smoke entrypoint: verifies CUDA availability and writes metrics.json."""
import json
import torch

def main() -> None:
    device = "cuda" if torch.cuda.is_available() else "cpu"
    tensor = torch.ones((256, 256), device=device)
    result = {"device": device, "sum": float(tensor.sum().item()), "smoke_ok": True}
    with open("metrics.json", "w", encoding="utf-8") as f:
        json.dump(result, f)
    print(json.dumps(result))

if __name__ == "__main__":
    main()
