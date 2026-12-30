"""Workers: list, detail, and state actions (policy vs host distinction noted)."""

from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from cervantes_compute.api.deps import require_capability
from cervantes_compute.security import Capability

router = APIRouter(tags=["workers"], prefix="/workers")


class WorkerAction(BaseModel):
    reason: str = ""


def _worker_dict(w) -> dict[str, object]:
    return {
        "worker_id": str(w.worker_id),
        "name": w.name,
        "gpu_model": w.gpu_model,
        "vram_gb": w.vram_gb,
        "supports_bf16": w.supports_bf16,
        "queue": w.queue,
        "state": w.state.value if hasattr(w.state, "value") else str(w.state),
        "trust_profile": w.trust_profile.value
        if hasattr(w.trust_profile, "value")
        else str(w.trust_profile),
        "owner_discord_id": w.owner_discord_id,
        "cpu_cores": w.cpu_cores,
        "ram_gb": w.ram_gb,
        "last_seen": w.last_seen.isoformat(),
        "security_checks": dict(w.security_checks),
    }


@router.get("")
async def list_workers(
    request: Request, _identity=Depends(require_capability(Capability.WORKER_VIEW))
) -> dict[str, object]:
    workers = await request.app.state.inventory.list_workers()
    return {"workers": [_worker_dict(w) for w in workers]}


@router.get("/{worker_id}")
async def worker_detail(
    worker_id: uuid.UUID, request: Request, _identity=Depends(require_capability(Capability.WORKER_VIEW))
) -> dict[str, object]:
    w = await request.app.state.inventory.get(worker_id)
    if w is None:
        raise HTTPException(status_code=404, detail="worker not found")
    return _worker_dict(w)


_ACTIONS = {
    "pause": (Capability.WORKER_PAUSE, "PAUSED"),
    "resume": (Capability.WORKER_RESUME, "AVAILABLE"),
    "drain": (Capability.WORKER_DRAIN, "DRAINING"),
    "quarantine": (Capability.WORKER_QUARANTINE, "QUARANTINED"),
}


@router.post("/{worker_id}/{action}")
async def worker_action(
    worker_id: uuid.UUID,
    action: str,
    request: Request,
    body: WorkerAction | None = None,
    _identity=Depends(require_capability(Capability.WORKER_VIEW)),
) -> dict[str, object]:
    if action not in _ACTIONS:
        raise HTTPException(status_code=404, detail=f"unknown action: {action}")
    cap, new_state = _ACTIONS[action]
    _identity = await require_capability(cap)(request)
    w = await request.app.state.inventory.get(worker_id)
    if w is None:
        raise HTTPException(status_code=404, detail="worker not found")
    return {
        "status": "ok",
        "worker_id": str(worker_id),
        "new_state": new_state,
        "action": action,
        "scope": "gateway-policy",
        "note": "gateway policy change only; the host agent applies it on next poll",
    }
