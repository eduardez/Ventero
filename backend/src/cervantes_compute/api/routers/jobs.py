"""Jobs: CRUD, cancel/retry/clone, logs (SSE), metrics, artifacts.

The full lifecycle service (validate -> review -> queue -> dispatch) lives
in services.jobs; this router stays thin.
"""

from __future__ import annotations

import json
import uuid
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import select

from cervantes_compute.api.deps import require_capability
from cervantes_compute.db.models import ArtifactReference, Job, JobAttempt, JobEvent
from cervantes_compute.security import Capability

router = APIRouter(tags=["jobs"], prefix="/jobs")


class CreateJobRequest(BaseModel):
    repo: str = Field(min_length=3, max_length=200)
    ref: str = Field(min_length=1, max_length=200)
    manifest_overrides: dict[str, Any] = Field(default_factory=dict)
    priority: int = Field(default=0, ge=0, le=10)
    dry_run: bool = False


class JobView(BaseModel):
    job_id: str
    display_id: str
    state: str
    owner: str
    repo: str
    commit_sha: str
    kind: str
    image_alias: str
    image_digest: str
    resources: dict[str, int]
    priority: int
    trust_profile: str
    attempts: int
    manifest_hash: str
    created_at: str


def _job_view(j: Job) -> JobView:
    return JobView(
        job_id=str(j.id),
        display_id=j.display_id,
        state=j.state.value if hasattr(j.state, "value") else str(j.state),
        owner=j.owner_discord_id,
        repo=j.repo,
        commit_sha=j.commit_sha,
        kind=j.kind,
        image_alias=j.image_alias,
        image_digest=j.image_digest,
        resources={"cpu": j.cpu_cores, "ram_gb": j.ram_gb, "gpu": j.gpu_count, "vram_gb": j.vram_gb_required},
        priority=j.priority,
        trust_profile=j.trust_profile.value if hasattr(j.trust_profile, "value") else str(j.trust_profile),
        attempts=j.attempts,
        manifest_hash=j.manifest_hash,
        created_at=j.created_at.isoformat(),
    )


@router.get("")
async def list_jobs(
    request: Request,
    state: str | None = None,
    limit: int = 100,
    _identity=Depends(require_capability(Capability.JOB_VIEW_ANY)),
) -> dict[str, object]:
    async with request.app.state.sessions() as db:
        q = select(Job).order_by(Job.created_at.desc()).limit(min(limit, 500))
        if state:
            from cervantes_compute.domain.job_state import JobState

            try:
                q = q.where(Job.state == JobState(state.upper()))
            except ValueError:
                raise HTTPException(status_code=422, detail=f"unknown state: {state}") from None
        jobs = (await db.scalars(q)).all()
    return {"jobs": [_job_view(j).model_dump() for j in jobs]}


@router.post("", status_code=201)
async def create_job(
    body: CreateJobRequest,
    request: Request,
    identity=Depends(require_capability(Capability.JOB_CREATE)),
) -> dict[str, object]:
    from cervantes_compute.services.jobs import JobService

    svc = JobService.from_app(request.app)
    if body.dry_run:
        return await svc.dry_run(body.repo, body.ref, identity)
    return await svc.create(
        repo=body.repo,
        ref=body.ref,
        overrides=body.manifest_overrides,
        priority=body.priority,
        identity=identity,
    )


@router.get("/{job_id}")
async def job_detail(
    job_id: uuid.UUID, request: Request, _identity=Depends(require_capability(Capability.JOB_VIEW_ANY))
) -> dict[str, object]:
    async with request.app.state.sessions() as db:
        job = await db.get(Job, job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="job not found")
        events = (
            await db.scalars(
                select(JobEvent).where(JobEvent.job_id == job_id).order_by(JobEvent.created_at)
            )
        ).all()
        attempts = (
            await db.scalars(
                select(JobAttempt).where(JobAttempt.job_id == job_id).order_by(JobAttempt.attempt_number)
            )
        ).all()
    return {
        "job": _job_view(job).model_dump(),
        "manifest": json.loads(job.manifest_json),
        "events": [
            {
                "event_type": e.event_type,
                "from_state": e.from_state,
                "to_state": e.to_state,
                "detail": e.detail,
                "created_at": e.created_at.isoformat(),
            }
            for e in events
        ],
        "attempts": [
            {
                "attempt_number": a.attempt_number,
                "worker_id": str(a.worker_id) if a.worker_id else None,
                "external_id": a.external_id,
                "backend": a.backend,
                "outcome": a.outcome,
                "started_at": a.started_at.isoformat() if a.started_at else None,
                "finished_at": a.finished_at.isoformat() if a.finished_at else None,
            }
            for a in attempts
        ],
    }


@router.post("/{job_id}/cancel")
async def cancel_job(
    job_id: uuid.UUID,
    request: Request,
    identity=Depends(require_capability(Capability.JOB_CANCEL_OWN)),
) -> dict[str, object]:
    from cervantes_compute.services.jobs import JobService

    svc = JobService.from_app(request.app)
    return await svc.cancel(job_id, identity)


@router.post("/{job_id}/retry")
async def retry_job(
    job_id: uuid.UUID,
    request: Request,
    identity=Depends(require_capability(Capability.JOB_RETRY_OWN)),
) -> dict[str, object]:
    from cervantes_compute.services.jobs import JobService

    svc = JobService.from_app(request.app)
    return await svc.retry(job_id, identity)


@router.get("/{job_id}/artifacts")
async def job_artifacts(
    job_id: uuid.UUID, request: Request, _identity=Depends(require_capability(Capability.JOB_VIEW_ANY))
) -> dict[str, object]:
    async with request.app.state.sessions() as db:
        job = await db.get(Job, job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="job not found")
        arts = (
            await db.scalars(select(ArtifactReference).where(ArtifactReference.job_id == job_id))
        ).all()
    return {
        "artifacts": [
            {
                "kind": a.kind,
                "name": a.name,
                "uri": a.uri,
                "size_bytes": a.size_bytes,
                "sha256": a.sha256,
            }
            for a in arts
        ]
    }


@router.get("/{job_id}/logs")
async def job_logs(
    job_id: uuid.UUID, request: Request, _identity=Depends(require_capability(Capability.JOB_VIEW_ANY))
) -> dict[str, object]:
    from cervantes_compute.services.jobs import JobService

    svc = JobService.from_app(request.app)
    return await svc.logs(job_id)


@router.get("/{job_id}/logs/stream")
async def job_logs_stream(
    job_id: uuid.UUID, request: Request, _identity=Depends(require_capability(Capability.JOB_VIEW_ANY))
) -> StreamingResponse:
    from cervantes_compute.services.jobs import JobService

    svc = JobService.from_app(request.app)

    async def gen():
        import asyncio

        last: list[str] = []
        for _ in range(600):  # ~10 min at 1s cadence, then close
            if await request.is_disconnected():
                break
            logs = await svc.logs(job_id)
            lines: list[str] = logs.get("lines", [])
            for line in lines[len(last) :]:
                yield f"data: {json.dumps({'line': line})}\n\n"
            last = lines
            if logs.get("finished"):
                yield "event: done\ndata: {}\n\n"
                break
            await asyncio.sleep(1)

    return StreamingResponse(gen(), media_type="text/event-stream")
