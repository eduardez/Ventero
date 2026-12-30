"""Source code provider port (GitHub in production, simulated in dev)."""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass


@dataclass(frozen=True)
class ResolvedSource:
    repo: str  # owner/name
    commit_sha: str
    manifest_raw: bytes  # cervantes.yaml contents at this SHA
    manifest_path: str


class SourceCodeProvider(ABC):
    """Resolves repos/refs to immutable sources. Repo allow-list enforced."""

    @abstractmethod
    async def resolve(self, repo: str, ref: str) -> ResolvedSource:
        """Resolve ref (branch/sha/tag) to a commit SHA and read the manifest.

        Raises if the repo is not allow-listed or the ref cannot resolve.
        """

    @abstractmethod
    async def allowed_repos(self) -> tuple[str, ...]: ...
