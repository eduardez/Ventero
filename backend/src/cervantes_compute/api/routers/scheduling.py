"""Scheduling endpoints: simulator + manual trigger (admin)."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field

from cervantes_compute.api.deps import require_capability
from cervantes_compute.security import Capability

router = APIRouter(tags=["scheduling"], prefix="/scheduling")


class SimulateRequest(BaseModel):
    needs_bf16: bool = False
    vram_gb_required: int = Field(default=4, ge=1, le=141)
    trust_profile: str = "REVIEWED_RESEARCH"
    dataset: str | None = None
    owner_discord_id: str = "sim-user"


@router.post("/simulate")
async def simulate(
    body: SimulateRequest,
    request: Request,
    _identity=Depends(require_capability(Capability.SCHEDULER_SIMULATE)),
) -> dict[str, object]:
    """Same selection logic as the real scheduler; no reservation, no dispatch."""
    import uuid

    from cervantes_compute.domain.job_state import TrustProfile
    from cervantes_compute.scheduling.policy import SchedulingRequest, select_worker

    try:
        profile = TrustProfile(body.trust_profile.upper())
    except ValueError:
        from fastapi import HTTPException

        raise HTTPException(status_code=422, detail=f"unknown trust profile: {body.trust_profile}")
    workers = await request.app.state.inventory.list_workers()
    selection = select_worker(
        SchedulingRequest(
            job_id=uuid.uuid4(),
            owner_discord_id=body.owner_discord_id,
            needs_bf16=body.needs_bf16,
            vram_gb_required=body.vram_gb_required,
            trust_profile=profile,
            dataset=body.dataset,
        ),
        workers,
    )
    return {
        "selected_worker": selection.worker.name if selection.worker else None,
        "selected_worker_id": str(selection.worker.worker_id) if selection.worker else None,
        "reason": selection.reason,
        "detail": selection.detail,
        "candidates_considered": len(workers),
    }


@router.post("/run")
async def run_scheduler(
    request: Request, _identity=Depends(require_capability(Capability.SCHEDULER_DISPATCH))
) -> dict[str, object]:
    """Manual scheduler pass: queue pending jobs (simulation-safe)."""
    from cervantes_compute.services.jobs import JobService

    svc = JobService.from_app(request.app)
    dispatched = await svc.queue_pending()
    reconciled = await svc.reconcile()
    return {"dispatched": dispatched, **reconciled}


@router.get("/status")
async def scheduler_status(
    request: Request, _identity=Depends(require_capability(Capability.QUEUE_VIEW))
) -> dict[str, object]:
    return {
        "single_instance": "postgresql-advisory-lock",
        "heartbeat_seconds": request.app.state.settings.scheduler_heartbeat_seconds,
        "reservation_ttl_seconds": request.app.state.settings.reservation_ttl_seconds,
        "mode": "simulation" if request.app.state.settings.simulation_mode else "production",
    }
