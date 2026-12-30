"""Job lifecycle service: create/validate/review/queue/dispatch/reconcile.

Every state mutation goes through the domain state machine; every dispatch
goes through reservations with expiry + heartbeat (PR #61 idea, reimplemented).
"""

from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime, timedelta

from fastapi import HTTPException

from cervantes_compute.domain.job_state import (
    InvalidTransitionError,
    JobState,
    JobStateMachine,
    TrustProfile,
)
from cervantes_compute.domain.manifest import (
    CervantesManifest,
    JobKind,
    manifest_hash,
    parse_manifest,
)
from cervantes_compute.ports.auth import Identity
from cervantes_compute.ports.execution import ExecutionStatus
from cervantes_compute.security import Capability
from cervantes_compute.scheduling.policy import SchedulingRequest, select_worker

from ..db.models import ArtifactReference, Job, JobAttempt, JobEvent, ResourceReservation
from ..domain.job_state import WorkerState

# Runtime catalog: alias -> image@digest (configs/runtimes.example.yaml mirrors this).
RUNTIME_CATALOG: dict[str, tuple[str, str]] = {
    "pytorch-2-7-cuda12": (
        "pytorch/pytorch:2.7.1-cuda12.6-cudnn9-runtime",
        "sha256:2b59b1b91885677814f78be1f8df48a25d5dc952eb6580eaecfefca510f9afd3",
    ),
}

ALLOWED_DATASETS = ("minigolfo-es-v1", "minigolfo-ca-v1", "synthetic-grid")


class JobService:
    """Orchestrates jobs against DB (truth) + execution backend (observer)."""

    def __init__(self, app) -> None:  # app: FastAPI instance
        self.app = app
        self.sessions = app.state.sessions
        self.settings = app.state.settings

    @classmethod
    def from_app(cls, app) -> "JobService":
        return cls(app)

    # --- helpers ---

    async def _record_event(
        self,
        db,
        job_id: uuid.UUID,
        event_type: str,
        from_state=None,
        to_state=None,
        detail: str = "",
        actor: str | None = None,
    ) -> None:
        db.add(
            JobEvent(
                job_id=job_id,
                event_type=event_type,
                from_state=from_state.value if hasattr(from_state, "value") else from_state,
                to_state=to_state.value if hasattr(to_state, "value") else to_state,
                actor_discord_id=actor,
                detail=detail,
            )
        )

    def _transition(self, job: Job, to_state: JobState) -> None:
        current = job.state if isinstance(job.state, JobState) else JobState(job.state)
        job.state = JobStateMachine.transition(current, to_state)

    # --- create / validate ---

    async def dry_run(self, repo: str, ref: str, identity: Identity) -> dict[str, object]:
        """Resolve + parse + validate without persisting."""
        source = await self.app.state.source.resolve(repo, ref)
        manifest = parse_manifest(source.manifest_raw)
        issues = self._validate(manifest)
        return {
            "dry_run": True,
            "repo": repo,
            "commit_sha": source.commit_sha,
            "manifest_hash": manifest_hash(manifest),
            "valid": not issues,
            "issues": issues,
            "resolved_image": self._image(manifest),
        }

    async def create(
        self,
        *,
        repo: str,
        ref: str,
        overrides: dict[str, object],
        priority: int,
        identity: Identity,
    ) -> dict[str, object]:
        source = await self.app.state.source.resolve(repo, ref)
        manifest = parse_manifest(source.manifest_raw)
        if overrides:  # restricted: params only in the MVP
            merged = manifest.model_dump(mode="json")
            merged.setdefault("params", {}).update(overrides.get("params", {}))
            manifest = parse_manifest(json.dumps(merged))
        issues = self._validate(manifest)
        if issues:
            raise HTTPException(status_code=422, detail={"message": "manifest invalid", "issues": issues})
        image, digest = self._image(manifest)
        async with self.sessions() as db:
            seq = (
                await db.execute(Job.__table__.select().order_by(None))
            )  # placeholder; display_id assigned below
            display = await self._next_display_id(db)
            job = Job(
                id=uuid.uuid4(),
                display_id=display,
                owner_discord_id=identity.user_id,
                guild_id=identity.guild_id,
                repo=repo,
                commit_sha=source.commit_sha,
                manifest_json=json.dumps(manifest.model_dump(mode="json")),
                manifest_hash=manifest_hash(manifest),
                image_alias=manifest.image,
                image_digest=digest,
                cpu_cores=manifest.resources.cpu,
                ram_gb=manifest.resources.ram_gb,
                gpu_count=manifest.resources.gpu,
                needs_bf16=bool(manifest.params.get("needs_bf16", False)),
                vram_gb_required=int(manifest.params.get("vram_gb_required", 4)),
                kind=manifest.kind.value,
                priority=priority,
                trust_profile=(
                    TrustProfile.TRUSTED_SMOKE
                    if manifest.kind is JobKind.SMOKE
                    else TrustProfile.REVIEWED_RESEARCH
                ),
                state=JobState.VALIDATING,
            )
            db.add(job)
            await self._record_event(db, job.id, "submitted", to_state=JobState.VALIDATING)
            await db.commit()
            job_id, display_id = job.id, job.display_id
        return {"job_id": str(job_id), "display_id": display_id, "state": "VALIDATING"}

    async def _next_display_id(self, db) -> str:
        from sqlalchemy import func, select

        count = (await db.execute(select(func.count()).select_from(Job))).scalar_one()
        return f"CL-{count + 1:06d}"

    def _validate(self, manifest: CervantesManifest) -> list[str]:
        issues: list[str] = []
        if manifest.image not in RUNTIME_CATALOG:
            issues.append(f"unknown image alias: {manifest.image}")
        if manifest.dataset is not None and manifest.dataset not in ALLOWED_DATASETS:
            issues.append(f"dataset not allow-listed: {manifest.dataset}")
        return issues

    def _image(self, manifest: CervantesManifest) -> tuple[str, str]:
        return RUNTIME_CATALOG.get(manifest.image, (manifest.image, "unknown"))

    # --- review ---

    async def review(
        self, job_id: uuid.UUID, decision: str, identity: Identity, notes: str = ""
    ) -> dict[str, object]:
        from ..db.models import Review

        async with self.sessions() as db:
            job = await db.get(Job, job_id)
            if job is None:
                raise HTTPException(status_code=404, detail="job not found")
            current = JobState(job.state)
            to = JobState.APPROVED if decision == "approved" else JobState.REJECTED
            db.add(
                Review(
                    job_id=job_id,
                    reviewer_discord_id=identity.user_id,
                    decision=decision,
                    notes=notes,
                )
            )
            try:
                self._transition(job, to)
            except InvalidTransitionError as e:
                raise HTTPException(status_code=409, detail=str(e)) from e
            await self._record_event(
                db, job_id, "review", from_state=current, to_state=to, detail=decision
            )
            await db.commit()
        return {"job_id": str(job_id), "state": to.value}

    # --- queue / dispatch ---

    async def queue_pending(self) -> int:
        """Move APPROVED jobs to WAITING_FOR_RESOURCES and try to dispatch."""
        from sqlalchemy import select

        dispatched = 0
        async with self.sessions() as db:
            jobs = (
                await db.scalars(select(Job).where(Job.state == JobState.APPROVED))
            ).all()
            for job in jobs:
                self._transition(job, JobState.WAITING_FOR_RESOURCES)
                dispatched += await self._try_dispatch(db, job)
            await db.commit()
        return dispatched

    async def _try_dispatch(self, db, job: Job) -> int:
        workers = await self.app.state.inventory.list_workers()
        reserved_ids = await self._active_reservation_worker_ids(db)
        request = SchedulingRequest(
            job_id=job.id,
            owner_discord_id=job.owner_discord_id,
            needs_bf16=job.needs_bf16,
            vram_gb_required=job.vram_gb_required,
            trust_profile=job.trust_profile,
        )
        selection = select_worker(request, workers, reserved_worker_ids=reserved_ids)
        if selection.worker is None:
            await self._record_event(
                db, job.id, "scheduling-rejected", detail=f"{selection.reason}: {selection.detail}"
            )
            return 0
        worker = selection.worker
        # Reserve (unique active per worker) -> dispatch idempotently per attempt.
        reservation = ResourceReservation(
            job_id=job.id,
            worker_id=worker.worker_id,
            active=True,
            expires_at=datetime.now(UTC) + timedelta(seconds=self.settings.reservation_ttl_seconds),
        )
        db.add(reservation)
        try:
            await db.flush()
        except Exception:
            await db.rollback()
            await self._record_event(db, job.id, "reservation-conflict")
            return 0
        attempt = JobAttempt(
            job_id=job.id,
            attempt_number=job.attempts + 1,
            worker_id=worker.worker_id,
        )
        db.add(attempt)
        await db.flush()
        handle = await self.app.state.execution.dispatch(
            job_id=job.id,
            attempt_id=attempt.id,
            worker_id=worker.worker_id,
            queue=worker.queue,
            image_alias=job.image_alias,
            image_digest=job.image_digest,
            entrypoint=json.loads(job.manifest_json)["entrypoint"],
            params=json.loads(job.manifest_json).get("params", {}),
            repo=job.repo,
            commit_sha=job.commit_sha,
            max_runtime_minutes=int(json.loads(job.manifest_json).get("max_runtime_minutes", 60)),
            tags={"cervantes_job_id": str(job.id)},
        )
        attempt.external_id = handle.external_id
        attempt.backend = handle.backend
        job.attempts += 1
        job.assigned_worker_id = worker.worker_id
        self._transition(job, JobState.QUEUED)
        await self._record_event(
            db,
            job.id,
            "dispatched",
            to_state=JobState.QUEUED,
            detail=f"worker={worker.name} queue={worker.queue} attempt={attempt.attempt_number}",
        )
        return 1

    async def _active_reservation_worker_ids(self, db) -> frozenset[uuid.UUID]:
        from sqlalchemy import select

        now = datetime.now(UTC)
        rows = (
            await db.scalars(
                select(ResourceReservation).where(ResourceReservation.active.is_(True))
            )
        ).all()
        # SQLite returns naive datetimes; make them aware before comparing.
        def _aware(dt: datetime) -> datetime:
            return dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt

        return frozenset(
            r.worker_id for r in rows if r.expires_at is None or _aware(r.expires_at) > now
        )

    # --- observe / cancel / retry ---

    async def logs(self, job_id: uuid.UUID) -> dict[str, object]:
        from sqlalchemy import select

        async with self.sessions() as db:
            job = await db.get(Job, job_id)
            if job is None:
                raise HTTPException(status_code=404, detail="job not found")
            attempt = (
                await db.scalars(
                    select(JobAttempt)
                    .where(JobAttempt.job_id == job_id)
                    .order_by(JobAttempt.attempt_number.desc())
                    .limit(1)
                )
            ).first()
        if attempt is None or not attempt.external_id:
            return {"lines": [], "finished": True}
        from cervantes_compute.ports.execution import ExecutionHandle

        handle = ExecutionHandle(
            backend=attempt.backend or "simulated",
            external_id=attempt.external_id,
            queue="",
            created_at=datetime.now(UTC),
        )
        obs = await self.app.state.execution.observe(handle)
        return {"lines": list(obs.log_tail), "finished": obs.status not in (ExecutionStatus.RUNNING, ExecutionStatus.STARTING)}

    async def cancel(self, job_id: uuid.UUID, identity: Identity) -> dict[str, object]:
        from sqlalchemy import select

        async with self.sessions() as db:
            job = await db.get(Job, job_id)
            if job is None:
                raise HTTPException(status_code=404, detail="job not found")
            if job.owner_discord_id != identity.user_id:
                _identity = await self._require_cap(identity, Capability.JOB_CANCEL_ANY)
            current = JobState(job.state)
            to = JobState.CANCELLING if current in (JobState.RUNNING, JobState.STARTING, JobState.QUEUED) else JobState.CANCELLED
            try:
                self._transition(job, to)
            except InvalidTransitionError as e:
                raise HTTPException(status_code=409, detail=str(e)) from e
            await self._record_event(db, job_id, "cancel", from_state=current, to_state=to, actor=identity.user_id)
            await db.commit()
        if to is JobState.CANCELLING:
            attempt = await self._latest_attempt(job_id)
            if attempt and attempt.external_id:
                from cervantes_compute.ports.execution import ExecutionHandle

                await self.app.state.execution.cancel(
                    ExecutionHandle(backend=attempt.backend or "simulated", external_id=attempt.external_id, queue="", created_at=datetime.now(UTC))
                )
        return {"job_id": str(job_id), "state": to.value}

    async def _require_cap(self, identity: Identity, cap: Capability) -> Identity:
        caps = await self.app.state.authz.capabilities(identity)
        if cap.value not in caps:
            raise HTTPException(status_code=403, detail="forbidden")
        return identity

    async def _latest_attempt(self, job_id: uuid.UUID) -> JobAttempt | None:
        from sqlalchemy import select

        async with self.sessions() as db:
            return (
                await db.scalars(
                    select(JobAttempt)
                    .where(JobAttempt.job_id == job_id)
                    .order_by(JobAttempt.attempt_number.desc())
                    .limit(1)
                )
            ).first()

    async def retry(self, job_id: uuid.UUID, identity: Identity) -> dict[str, object]:
        async with self.sessions() as db:
            job = await db.get(Job, job_id)
            if job is None:
                raise HTTPException(status_code=404, detail="job not found")
            if job.owner_discord_id != identity.user_id:
                await self._require_cap(identity, Capability.JOB_RETRY_ANY)
            if job.attempts >= job.max_attempts:
                raise HTTPException(status_code=409, detail="max attempts reached")
            current = JobState(job.state)
            try:
                self._transition(job, JobState.WAITING_FOR_RESOURCES)
            except InvalidTransitionError as e:
                raise HTTPException(status_code=409, detail=str(e)) from e
            await self._record_event(db, job_id, "retry", from_state=current, to_state=JobState.WAITING_FOR_RESOURCES, actor=identity.user_id)
            await db.commit()
        dispatched = await self.queue_pending()
        return {"job_id": str(job_id), "state": "WAITING_FOR_RESOURCES", "dispatched_now": dispatched}

    # --- reconciliation ---

    async def reconcile(self) -> dict[str, int]:
        """Sync DB truth with execution backend; store artifacts; finalize states."""
        from sqlalchemy import select

        synced = finalized = 0
        async with self.sessions() as db:
            active = (
                await db.scalars(
                    select(Job).where(
                        Job.state.in_([JobState.QUEUED, JobState.STARTING, JobState.RUNNING])
                    )
                )
            ).all()
            for job in active:
                attempt = (
                    await db.scalars(
                        select(JobAttempt)
                        .where(JobAttempt.job_id == job.id)
                        .order_by(JobAttempt.attempt_number.desc())
                        .limit(1)
                    )
                ).first()
                if attempt is None or not attempt.external_id:
                    continue
                from cervantes_compute.ports.execution import ExecutionHandle

                handle = ExecutionHandle(
                    backend=attempt.backend or "simulated",
                    external_id=attempt.external_id,
                    queue="",
                    created_at=datetime.now(UTC),
                )
                obs = await self.app.state.execution.observe(handle)
                synced += 1
                for art in obs.artifacts:
                    exists = (
                        await db.scalars(
                            select(ArtifactReference).where(
                                ArtifactReference.job_id == job.id,
                                ArtifactReference.name == art.name,
                                ArtifactReference.kind == art.kind,
                            )
                        )
                    ).first()
                    if exists is None:
                        db.add(
                            ArtifactReference(
                                job_id=job.id,
                                attempt_id=attempt.id,
                                kind=art.kind,
                                name=art.name,
                                uri=art.uri,
                                size_bytes=art.size_bytes,
                                sha256=art.sha256,
                            )
                        )
                mapping = {
                    ExecutionStatus.COMPLETED: JobState.COMPLETED,
                    ExecutionStatus.FAILED: JobState.FAILED,
                    ExecutionStatus.TIMED_OUT: JobState.TIMED_OUT,
                    ExecutionStatus.INTERRUPTED: JobState.INTERRUPTED,
                    ExecutionStatus.CANCELLED: JobState.CANCELLED,
                }
                to = mapping.get(obs.status)
                if to is not None:
                    current = JobState(job.state)
                    if to is JobState.CANCELLED and current is JobState.CANCELLING:
                        self._transition(job, to)
                    elif current is not JobState.CANCELLING:
                        self._transition(job, to)
                    attempt.outcome = obs.status.value
                    attempt.finished_at = datetime.now(UTC)
                    await self._record_event(db, job.id, "finalized", from_state=current, to_state=to, detail=obs.status.value)
                    finalized += 1
                    # Release the worker reservation.
                    for r in (
                        await db.scalars(
                            select(ResourceReservation).where(
                                ResourceReservation.job_id == job.id, ResourceReservation.active.is_(True)
                            )
                        )
                    ).all():
                        r.active = False
            await db.commit()
        return {"synced": synced, "finalized": finalized}
