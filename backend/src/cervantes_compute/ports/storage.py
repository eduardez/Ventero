"""Artifact storage port (metadata-only in the MVP)."""

from __future__ import annotations

from abc import ABC, abstractmethod

from cervantes_compute.ports.execution import ArtifactRef


class ArtifactStorage(ABC):
    """Artifacts stay inside the execution backend; we only reference them."""

    @abstractmethod
    async def list_for_job(self, external_job_ref: str) -> list[ArtifactRef]: ...

    @abstractmethod
    async def describe(self, artifact: ArtifactRef) -> dict[str, object]:
        """Metadata description without external delivery."""
