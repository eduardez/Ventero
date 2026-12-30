"""Simulated worker inventory with addendum §15 fixtures."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

from cervantes_compute.domain.job_state import TrustProfile, WorkerState
from cervantes_compute.ports.inventory import Worker, WorkerInventory


def _worker(
    name: str,
    gpu_model: str,
    vram_gb: int,
    supports_bf16: bool,
    queue: str,
    state: WorkerState = WorkerState.AVAILABLE,
    trust_profile: TrustProfile = TrustProfile.REVIEWED_RESEARCH,
    security_checks: dict[str, bool] | None = None,
) -> Worker:
    return Worker(
        worker_id=uuid.uuid5(uuid.NAMESPACE_DNS, f"sim.{name}"),
        name=name,
        gpu_model=gpu_model,
        vram_gb=vram_gb,
        supports_bf16=supports_bf16,
        queue=queue,
        state=state,
        trust_profile=trust_profile,
        owner_discord_id="000000000000000000",
        cpu_cores=8,
        ram_gb=32,
        last_seen=datetime.now(UTC),
        security_checks=security_checks
        or {
            "credentials_mounted": True,
            "docker_socket_exposed": True,
            "privileged_containers": False,
            "selinux_enforcing": True,
        },
    )


def default_workers() -> list[Worker]:
    """Fixture pool: Israfel (GTX 1050, trusted smoke only) + shared RTX 3090."""
    return [
        _worker(
            "israfel",
            gpu_model="NVIDIA GeForce GTX 1050",
            vram_gb=4,
            supports_bf16=False,
            queue="gpu-israfel",
            trust_profile=TrustProfile.TRUSTED_SMOKE,
            security_checks={
                # Known risk (documented): agent mounts Git/SSH credentials,
                # hence restricted to trusted smoke tests.
                "credentials_mounted": True,
                "docker_socket_exposed": True,
                "privileged_containers": True,
                "selinux_enforcing": False,
            },
        ),
        _worker(
            "shared-3090",
            gpu_model="NVIDIA GeForce RTX 3090",
            vram_gb=24,
            supports_bf16=True,
            queue="gpu-shared",
            trust_profile=TrustProfile.DEDICATED_SECURE,
        ),
        _worker(
            "offline-4090",
            gpu_model="NVIDIA GeForce RTX 4090",
            vram_gb=24,
            supports_bf16=True,
            queue="gpu-shared",
            state=WorkerState.OFFLINE,
        ),
        _worker(
            "pending-a100",
            gpu_model="NVIDIA A100 80GB",
            vram_gb=80,
            supports_bf16=True,
            queue="gpu-dedicated",
            state=WorkerState.PENDING_APPROVAL,
            trust_profile=TrustProfile.DEDICATED_SECURE,
        ),
        _worker(
            "quarantined-h200",
            gpu_model="NVIDIA H200",
            vram_gb=141,
            supports_bf16=True,
            queue="gpu-dedicated",
            state=WorkerState.QUARANTINED,
            trust_profile=TrustProfile.QUARANTINED,
        ),
        _worker(
            "paused-3060",
            gpu_model="NVIDIA GeForce RTX 3060",
            vram_gb=12,
            supports_bf16=True,
            queue="gpu-shared",
            state=WorkerState.PAUSED,
        ),
    ]


class SimulatedWorkerInventory(WorkerInventory):
    """In-memory worker inventory seeded with addendum fixtures."""

    def __init__(self, workers: list[Worker] | None = None) -> None:
        self._workers = {w.worker_id: w for w in (workers or default_workers())}

    async def list_workers(self) -> list[Worker]:
        return list(self._workers.values())

    async def get(self, worker_id: uuid.UUID) -> Worker | None:
        return self._workers.get(worker_id)
