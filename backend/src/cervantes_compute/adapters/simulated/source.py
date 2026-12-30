"""Simulated source code provider: allow-listed repos resolve deterministically."""

from __future__ import annotations

import hashlib
from dataclasses import dataclass

from cervantes_compute.ports.source_code import ResolvedSource, SourceCodeProvider

ALLOWED_REPOS = (
    "cervanteslabs/parametro-golfo",
    "cervanteslabs/minigolfo-baseline",
    "eduardez/ventero-experiments",
)


def _sha_for(repo: str, ref: str) -> str:
    if len(ref) == 40 and all(c in "0123456789abcdef" for c in ref.lower()):
        return ref.lower()
    return hashlib.sha1(f"{repo}@{ref}".encode()).hexdigest()


def _manifest_for(repo: str) -> bytes:
    return (
        f'{{"version":1,"kind":"training","image":"pytorch-2-7-cuda12",'
        f'"entrypoint":"train/main.py","resources":{{"cpu":8,"ram_gb":32,"gpu":1}},'
        f'"max_runtime_minutes":120,"outputs":["metrics/run.json"]}}'
    ).encode()


@dataclass
class SimulatedSourceCodeProvider(SourceCodeProvider):
    """No network: refs hash to stable SHAs, manifests are static per repo."""

    repos: tuple[str, ...] = ALLOWED_REPOS

    async def resolve(self, repo: str, ref: str) -> ResolvedSource:
        if repo not in self.repos:
            raise LookupError(f"repo not allow-listed: {repo}")
        return ResolvedSource(
            repo=repo,
            commit_sha=_sha_for(repo, ref),
            manifest_raw=_manifest_for(repo),
            manifest_path="cervantes.yaml",
        )

    async def allowed_repos(self) -> tuple[str, ...]:
        return self.repos
