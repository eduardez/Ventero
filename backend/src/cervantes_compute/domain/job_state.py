"""Job lifecycle state machine, worker states and trust profiles."""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from enum import StrEnum


class JobState(StrEnum):
    SUBMITTED = "SUBMITTED"
    VALIDATING = "VALIDATING"
    PENDING_REVIEW = "PENDING_REVIEW"
    APPROVED = "APPROVED"
    WAITING_FOR_RESOURCES = "WAITING_FOR_RESOURCES"
    QUEUED = "QUEUED"
    STARTING = "STARTING"
    RUNNING = "RUNNING"
    CANCELLING = "CANCELLING"
    CANCELLED = "CANCELLED"
    COMPLETED = "COMPLETED"
    FAILED = "FAILED"
    TIMED_OUT = "TIMED_OUT"
    INTERRUPTED = "INTERRUPTED"
    REJECTED = "REJECTED"
    BLOCKED = "BLOCKED"


class WorkerState(StrEnum):
    PENDING_APPROVAL = "PENDING_APPROVAL"
    AVAILABLE = "AVAILABLE"
    BUSY = "BUSY"
    PAUSED = "PAUSED"
    DRAINING = "DRAINING"
    OFFLINE = "OFFLINE"
    QUARANTINED = "QUARANTINED"
    UNKNOWN = "UNKNOWN"


class TrustProfile(StrEnum):
    TRUSTED_SMOKE = "TRUSTED_SMOKE"
    REVIEWED_RESEARCH = "REVIEWED_RESEARCH"
    DEDICATED_SECURE = "DEDICATED_SECURE"
    QUARANTINED = "QUARANTINED"


# Explicit transition table. Any transition not listed is illegal.
_TRANSITIONS: Mapping[JobState, frozenset[JobState]] = {
    JobState.SUBMITTED: frozenset(
        {JobState.VALIDATING, JobState.REJECTED, JobState.CANCELLED}
    ),
    JobState.VALIDATING: frozenset(
        {JobState.PENDING_REVIEW, JobState.APPROVED, JobState.REJECTED, JobState.CANCELLED}
    ),
    JobState.PENDING_REVIEW: frozenset(
        {JobState.APPROVED, JobState.REJECTED, JobState.CANCELLED, JobState.BLOCKED}
    ),
    JobState.APPROVED: frozenset(
        {JobState.WAITING_FOR_RESOURCES, JobState.CANCELLED, JobState.BLOCKED}
    ),
    JobState.WAITING_FOR_RESOURCES: frozenset(
        {JobState.QUEUED, JobState.CANCELLED, JobState.FAILED, JobState.BLOCKED}
    ),
    JobState.QUEUED: frozenset(
        {
            JobState.STARTING,
            JobState.CANCELLED,
            JobState.FAILED,
            JobState.BLOCKED,
            # The remote backend may finalize without us observing STARTING.
            JobState.COMPLETED,
            JobState.TIMED_OUT,
            JobState.INTERRUPTED,
        }
    ),
    JobState.STARTING: frozenset(
        {
            JobState.RUNNING,
            JobState.FAILED,
            JobState.CANCELLED,
            JobState.CANCELLING,
            JobState.INTERRUPTED,
            JobState.TIMED_OUT,
        }
    ),
    JobState.RUNNING: frozenset(
        {
            JobState.COMPLETED,
            JobState.FAILED,
            JobState.TIMED_OUT,
            JobState.INTERRUPTED,
            JobState.CANCELLING,
            JobState.CANCELLED,
        }
    ),
    JobState.CANCELLING: frozenset({JobState.CANCELLED, JobState.INTERRUPTED}),
    # Terminal states have no outgoing transitions.
    JobState.CANCELLED: frozenset(),
    JobState.COMPLETED: frozenset(),
    JobState.FAILED: frozenset({JobState.WAITING_FOR_RESOURCES}),  # retry
    JobState.TIMED_OUT: frozenset({JobState.WAITING_FOR_RESOURCES}),  # retry
    JobState.INTERRUPTED: frozenset({JobState.WAITING_FOR_RESOURCES}),  # retry
    JobState.REJECTED: frozenset(),
    JobState.BLOCKED: frozenset({JobState.WAITING_FOR_RESOURCES}),  # unblock
}


class InvalidTransitionError(Exception):
    """Raised when a job state transition is not allowed."""

    def __init__(self, from_state: JobState, to_state: JobState) -> None:
        super().__init__(f"illegal transition {from_state.value} -> {to_state.value}")
        self.from_state = from_state
        self.to_state = to_state


class JobStateMachine:
    """Guard for JobState transitions. All state mutations must pass through."""

    @staticmethod
    def can_transition(from_state: JobState, to_state: JobState) -> bool:
        return to_state in _TRANSITIONS[from_state]

    @staticmethod
    def transition(from_state: JobState, to_state: JobState) -> JobState:
        if not JobStateMachine.can_transition(from_state, to_state):
            raise InvalidTransitionError(from_state, to_state)
        return to_state

    @staticmethod
    def allowed(from_state: JobState) -> frozenset[JobState]:
        return _TRANSITIONS[from_state]


# Job-trust profile vs worker-trust profile placement matrix.
# TRUSTED_SMOKE jobs only on TRUSTED_SMOKE workers;
# REVIEWED_RESEARCH requires DEDICATED_SECURE workers;
# DEDICATED_SECURE jobs on DEDICATED_SECURE workers;
# QUARANTINED never receives jobs.
_PLACEMENT: Mapping[TrustProfile, frozenset[TrustProfile]] = {
    TrustProfile.TRUSTED_SMOKE: frozenset({TrustProfile.TRUSTED_SMOKE}),
    TrustProfile.REVIEWED_RESEARCH: frozenset({TrustProfile.DEDICATED_SECURE}),
    TrustProfile.DEDICATED_SECURE: frozenset({TrustProfile.DEDICATED_SECURE}),
    TrustProfile.QUARANTINED: frozenset(),
}


def placement_allowed(job_profile: TrustProfile, worker_profile: TrustProfile) -> bool:
    """Whether a job with `job_profile` may run on a worker with `worker_profile`."""
    return worker_profile in _PLACEMENT[job_profile]


@dataclass
class Job:
    """Core job aggregate. Persistence lives in adapters/postgres."""

    id: uuid.UUID
    display_id: str  # CL-000001 sequence, assigned by the repository
    owner_discord_id: str
    guild_id: str
    repo: str
    commit_sha: str
    manifest: dict[str, object]
    manifest_hash: str  # sha256 of normalized manifest JSON
    image_alias: str  # alias into runtime catalog, never a direct reference
    image_digest: str
    cpu_cores: int
    ram_gb: int
    gpu_count: int = 1
    needs_bf16: bool = False
    priority: int = 0
    trust_profile: TrustProfile = TrustProfile.REVIEWED_RESEARCH
    state: JobState = JobState.SUBMITTED
    assigned_worker_id: uuid.UUID | None = None
    attempts: int = 0
    max_attempts: int = 3
    created_at: datetime = field(default_factory=lambda: datetime.now(UTC))
    updated_at: datetime = field(default_factory=lambda: datetime.now(UTC))

    def advance(self, to_state: JobState) -> None:
        self.state = JobStateMachine.transition(self.state, to_state)
        self.updated_at = datetime.now(UTC)
