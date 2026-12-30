"""Execution backend port: dispatch and observe jobs on workers."""

from __future__ import annotations

import uuid
from abc import ABC, abstractmethod
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from enum import StrEnum


class ExecutionStatus(StrEnum):
    STARTING = "STARTING"
    RUNNING = "RUNNING"
    COMPLETED = "COMPLETED"
    FAILED = "FAILED"
    CANCELLED = "CANCELLED"
    TIMED_OUT = "TIMED_OUT"
    INTERRUPTED = "INTERRUPTED"
    UNKNOWN = "UNKNOWN"


@dataclass(frozen=True)
class ExecutionHandle:
    """Reference to a remote execution (e.g. a ClearML task)."""

    backend: str
    external_id: str  # ClearML task id
    queue: str
    created_at: datetime


@dataclass(frozen=True)
class ArtifactRef:
    """Metadata-only reference to a produced artifact."""

    kind: str  # "metric" | "artifact" | "log"
    name: str
    uri: str
    size_bytes: int | None = None
    sha256: str | None = None


@dataclass(frozen=True)
class ExecutionObservation:
    status: ExecutionStatus
    runtime_seconds: int | None
    log_tail: Sequence[str]
    artifacts: Sequence[ArtifactRef]


class ExecutionBackend(ABC):
    """Dispatches jobs and reports their status. Never the source of truth."""

    @abstractmethod
    async def test_connection(self) -> dict[str, object]:
        """Non-destructive connectivity/compatibility probe."""

    @abstractmethod
    async def dispatch(
        self,
        *,
        job_id: uuid.UUID,
        attempt_id: uuid.UUID,
        worker_id: uuid.UUID,
        queue: str,
        image_alias: str,
        image_digest: str,
        entrypoint: str,
        params: Mapping[str, object],
        repo: str,
        commit_sha: str,
        max_runtime_minutes: int,
        tags: Mapping[str, str],
    ) -> ExecutionHandle:
        """Create the remote execution. Must be idempotent per attempt_id."""

    @abstractmethod
    async def observe(self, handle: ExecutionHandle) -> ExecutionObservation:
        """Read status/logs/artifacts for one execution."""

    @abstractmethod
    async def cancel(self, handle: ExecutionHandle) -> None:
        """Best-effort cancellation; reconciliation confirms the outcome."""
