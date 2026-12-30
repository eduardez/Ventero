"""GitHub source code provider (httpx; GitHub App credentials referenced only)."""

from __future__ import annotations

import base64

import httpx

from cervantes_compute.ports.source_code import ResolvedSource, SourceCodeProvider

API = "https://api.github.com"


class GitHubSourceCodeProvider(SourceCodeProvider):
    """Resolves refs and reads `cervantes.yaml` at an immutable SHA."""

    def __init__(
        self,
        allowed_repos: tuple[str, ...],
        app_id: str = "",
        private_key_path: str = "",
        installation_id: str = "",
        token: str = "",
    ) -> None:
        self._allowed = allowed_repos
        self._app_id = app_id
        self._key_path = private_key_path
        self._installation_id = installation_id
        self._token = token  # PAT in dev; App token in production

    def _headers(self) -> dict[str, str]:
        headers = {"Accept": "application/vnd.github+json"}
        if self._token:
            headers["Authorization"] = f"Bearer {self._token}"
        return headers

    async def resolve(self, repo: str, ref: str) -> ResolvedSource:
        if repo not in self._allowed:
            raise LookupError(f"repo not allow-listed: {repo}")
        async with httpx.AsyncClient(timeout=30) as client:
            r = await client.get(
                f"{API}/repos/{repo}/commits/{ref}", headers=self._headers()
            )
            if r.status_code != 200:
                raise LookupError(f"cannot resolve {repo}@{ref}: HTTP {r.status_code}")
            sha = r.json()["sha"]
            m = await client.get(
                f"{API}/repos/{repo}/contents/cervantes.yaml",
                params={"ref": sha},
                headers=self._headers(),
            )
            if m.status_code != 200:
                raise LookupError(f"cervantes.yaml not found at {repo}@{sha[:12]}")
            raw = base64.b64decode(m.json()["content"])
            return ResolvedSource(
                repo=repo, commit_sha=sha, manifest_raw=raw, manifest_path="cervantes.yaml"
            )

    async def allowed_repos(self) -> tuple[str, ...]:
        return self._allowed
