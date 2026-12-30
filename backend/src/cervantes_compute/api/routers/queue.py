"""Queue & scheduler state + scheduling simulator endpoint."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import select

from cervantes_compute.api.deps import require_capability
from cervantes_compute.db.models import Job, ResourceReservation
from cervantes_compute.security import Capability

router = APIRouter(tags=["queue"], prefix="/queue")


@router.get("")
async def queue_state(
    request: Request, _identity=Depends(require_capability(Capability.QUEUE_VIEW))
) -> dict[str, object]:
    async with request.app.state.sessions() as db:
        waiting = (
            await db.scalars(
                select(Job).where(Job.state.in_(["WAITING_FOR_RESOURCES", "APPROVED", "QUEUED"]))
            )
        ).all()
        reservations = (
            await db.scalars(
                select(ResourceReservation).where(ResourceReservation.active.is_(True))
            )
        ).all()
    return {
        "depth": len(waiting),
        "jobs": [
            {
                "job_id": str(j.id),
                "display_id": j.display_id,
                "state": j.state.value if hasattr(j.state, "value") else str(j.state),
                "priority": j.priority,
                "owner": j.owner_discord_id,
            }
            for j in waiting
        ],
        "reservations": [
            {
                "job_id": str(r.job_id),
                "worker_id": str(r.worker_id),
                "expires_at": r.expires_at.isoformat(),
                "heartbeat_at": r.heartbeat_at.isoformat(),
            }
            for r in reservations
        ],
        "last_reconciliation": None,
    }


class SimulateRequest(BaseModel):
    needs_bf16: bool = False
    vram_gb_required: int = Field(default=4, ge=1, le=141)
    trust_profile: str = "REVIEWED_RESEARCH"
    dataset: str | None = None
    owner_discord_id: str = "sim-user"


@router.post("/../scheduling/simulate")
async def simulate_scheduling(
    body: SimulateRequest,
    request: Request,
    _identity=Depends(require_capability(Capability.SCHEDULER_SIMULATE)),
) -> dict[str, object]:
    """Same selection logic as the real scheduler; no reservation, no task."""
    from cervantes_compute.domain.job_state import TrustProfile
    from cervantes_compute.scheduling.policy import SchedulingRequest, select_worker

    try:
        profile = TrustProfile(body.trust_profile.upper())
    except ValueError:
        raise HTTPException(status_code=422, detail=f"unknown trust profile: {body.trust_profile}") from None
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
