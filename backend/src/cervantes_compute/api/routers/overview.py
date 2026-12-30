"""Overview: aggregate stats for the dashboard (from DB + inventory)."""

from __future__ import annotations

import json
from collections import Counter
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, Request
from sqlalchemy import func, select

from cervantes_compute.api.deps import require_capability
from cervantes_compute.db.models import Job, JobAttempt, Worker
from cervantes_compute.security import Capability

router = APIRouter(tags=["overview"], prefix="/overview")


@router.get("")
async def overview(
    request: Request, _identity=Depends(require_capability(Capability.METRICS_VIEW))
) -> dict[str, object]:
    """Pool + jobs + errors + queue snapshot. Empty data is real data."""
    session_factory = request.app.state.sessions
    workers = await request.app.state.inventory.list_workers()
    async with session_factory() as db:
        jobs_by_state = dict(
            (await db.execute(select(Job.state, func.count()).group_by(Job.state))).all()
        )
        active = sum(
            jobs_by_state.get(state, 0)
            for state in ("STARTING", "RUNNING", "CANCELLING", "QUEUED", "WAITING_FOR_RESOURCES")
        )
        completed_24h = (
            await db.execute(select(func.count()).select_from(Job))
        ).scalar_one()
        outcomes = dict(
            (
                await db.execute(
                    select(JobAttempt.outcome, func.count()).group_by(JobAttempt.outcome)
                )
            ).all()
        )
    return {
        "simulation": request.app.state.settings.simulation_mode,
        "pool": {
            "total": len(workers),
            "by_state": dict(Counter(w.state.value for w in workers)),
            "vram_total_gb": sum(w.vram_gb for w in workers),
        },
        "jobs": {
            "by_state": {k.value if hasattr(k, "value") else str(k): v for k, v in jobs_by_state.items()},
            "active": int(active),
            "completed_24h": int(completed_24h or 0),
        },
        "errors": {"by_outcome": {str(k or "unknown"): v for k, v in outcomes.items() if k}},
        "queue": {"depth": jobs_by_state.get("QUEUED", 0), "last_reconciliation": None},
        "generated_at": datetime.now(UTC).isoformat(),
    }
