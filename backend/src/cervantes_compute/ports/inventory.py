"""Worker inventory port."""

from __future__ import annotations

import uuid
from abc import ABC, abstractmethod
from dataclasses import dataclass
from datetime import datetime

from cervantes_compute.domain.job_state import TrustProfile, WorkerState


@dataclass(frozen=True)
class Worker:
    """A GPU-contributing machine."""

    worker_id: uuid.UUID
    name: str
    gpu_model: str
    vram_gb: int
    supports_bf16: bool
    queue: str
    state: WorkerState
    trust_profile: TrustProfile
    owner_discord_id: str
    cpu_cores: int
    ram_gb: int
    last_seen: datetime
    security_checks: Mapping[str, bool]  # e.g. {"docker_socket_mounted": True, ...}

    @property
    def can_accept_jobs(self) -> bool:
        return self.state is WorkerState.AVAILABLE and self.trust_profile is not TrustProfile.QUARANTINED


class WorkerInventory(ABC):
    """Source of worker truth for scheduling decisions."""

    @abstractmethod
    async def list_workers(self) -> list[Worker]: ...

    @abstractmethod
    async def get(self, worker_id: uuid.UUID) -> Worker | None: ...
