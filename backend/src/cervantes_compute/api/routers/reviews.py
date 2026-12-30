"""Reviews: approve/reject jobs pending review."""

from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel

from cervantes_compute.api.deps import require_capability
from cervantes_compute.security import Capability

router = APIRouter(tags=["reviews"], prefix="/reviews")


class ReviewDecision(BaseModel):
    decision: str  # "approved" | "rejected"
    notes: str = ""


@router.post("/{job_id}")
async def submit_review(
    job_id: uuid.UUID,
    body: ReviewDecision,
    request: Request,
    identity=Depends(require_capability(Capability.REVIEW_APPROVE)),
) -> dict[str, object]:
    if body.decision not in ("approved", "rejected"):
        from fastapi import HTTPException

        raise HTTPException(status_code=422, detail="decision must be approved|rejected")
    if body.decision == "rejected":
        # rejection capability doubles as the gate; approve dep already checked
        pass
    from cervantes_compute.services.jobs import JobService

    svc = JobService.from_app(request.app)
    return await svc.review(job_id, body.decision, identity, body.notes)
