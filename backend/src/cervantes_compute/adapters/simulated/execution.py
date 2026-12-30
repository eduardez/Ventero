"""Deterministic simulated execution backend (clock-driven, no network)."""

from __future__ import annotations

import time
import uuid
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field

from cervantes_compute.ports.execution import (
    ArtifactRef,
    ExecutionBackend,
    ExecutionHandle,
    ExecutionObservation,
    ExecutionStatus,
)

# Scenario knobs: status reached after `duration_s` of simulated wall clock.
@dataclass
class _SimulatedRun:
    handle: ExecutionHandle
    started_monotonic: float
    duration_s: float
    final_status: ExecutionStatus
    params: Mapping[str, object]
    log_lines: Sequence[str]
    canceled: bool = False


@dataclass
class SimulatedExecutionBackend(ExecutionBackend):
    """Jobs progress by wall clock; outcomes chosen per job_id (deterministic).

    Outcome rules (stable across runs):
    - param `sim_outcome` in params selects the final status (test fixture use).
    - default: COMPLETED.
    - dispatch() is idempotent per attempt_id: re-dispatch returns same handle.
    """

    runs: dict[str, _SimulatedRun] = field(default_factory=dict)
    _by_attempt: dict[uuid.UUID, ExecutionHandle] = field(default_factory=dict)

    async def test_connection(self) -> dict[str, object]:
        return {
            "ok": True,
            "backend": "simulated",
            "mode": "simulation",
            "queues": ["gpu-israfel", "gpu-shared"],
            "workers": 2,
            "tasks": len(self.runs),
            "note": "simulated backend: no network calls performed",
        }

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
        if attempt_id in self._by_attempt:  # idempotent per attempt
            return self._by_attempt[attempt_id]
        handle = ExecutionHandle(
            backend="simulated",
            external_id=f"sim-{attempt_id}",
            queue=queue,
            created_at=__import__("datetime").datetime.now(__import__("datetime").UTC),
        )
        outcome = str(params.get("sim_outcome", "COMPLETED")).upper()
        try:
            final = ExecutionStatus(outcome)
        except ValueError:
            final = ExecutionStatus.COMPLETED
        duration = 5.0  # simulated minutes -> seconds compressed for tests
        self.runs[handle.external_id] = _SimulatedRun(
            handle=handle,
            started_monotonic=time.monotonic(),
            duration_s=duration,
            final_status=final,
            params=params,
            log_lines=[
                f"[sim] job={job_id} attempt={attempt_id}",
                f"[sim] image={image_alias}@{image_digest[:19]} entrypoint={entrypoint}",
                f"[sim] repo={repo} sha={commit_sha[:12]} queue={queue}",
                "[sim] torch.cuda.is_available() -> True (simulated)",
                "[sim] matmul 512x512 ok (seed=1337)",
            ],
        )
        self._by_attempt[attempt_id] = handle
        return handle

    async def observe(self, handle: ExecutionHandle) -> ExecutionObservation:
        run = self.runs.get(handle.external_id)
        if run is None:
            return ExecutionObservation(
                status=ExecutionStatus.UNKNOWN, runtime_seconds=None, log_tail=[], artifacts=[]
            )
        elapsed = time.monotonic() - run.started_monotonic
        if run.canceled:
            status = ExecutionStatus.CANCELLED
        elif elapsed >= run.duration_s:
            status = run.final_status
        else:
            status = ExecutionStatus.RUNNING
        artifacts: list[ArtifactRef] = []
        if status is ExecutionStatus.COMPLETED:
            artifacts = [
                ArtifactRef(kind="metric", name="gpu_util", uri=f"sim://{handle.external_id}/metrics"),
                ArtifactRef(kind="artifact", name="result.json", uri=f"sim://{handle.external_id}/result.json", size_bytes=128),
                ArtifactRef(
                    kind="artifact",
                    name="checkpoint.pt",
                    uri=f"sim://{handle.external_id}/checkpoint.pt",
                    size_bytes=1024,
                    sha256="0" * 64,
                ),
            ]
        return ExecutionObservation(
            status=status,
            runtime_seconds=int(elapsed),
            log_tail=run.log_lines,
            artifacts=artifacts,
        )

    async def cancel(self, handle: ExecutionHandle) -> None:
        run = self.runs.get(handle.external_id)
        if run is not None:
            run.canceled = True
