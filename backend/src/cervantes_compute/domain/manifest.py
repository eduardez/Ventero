"""`cervantes.yaml` manifest contract: strict, bounded, traversal-free."""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Mapping, Sequence
from enum import StrEnum
from pathlib import PurePosixPath
from typing import Any, Self

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

MANIFEST_MAX_BYTES = 64 * 1024
MAX_RUNTIME_TRAINING_MINUTES = 240
MAX_RUNTIME_SMOKE_MINUTES = 10
MAX_CPU_CORES = 16
MAX_RAM_GB = 64

_PATH_RE = re.compile(r"^[A-Za-z0-9._/-]+$")
_SHA_RE = re.compile(r"^[0-9a-f]{40,64}$")


class ManifestError(ValueError):
    """Raised when a manifest violates the contract."""


class JobKind(StrEnum):
    SMOKE = "smoke"
    TRAINING = "training"


class ResourceSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    cpu: int = Field(ge=1, le=MAX_CPU_CORES)
    ram_gb: int = Field(ge=1, le=MAX_RAM_GB)
    gpu: int = Field(default=1, ge=1, le=1)  # exactly one GPU per job (MVP)


class _NoExtrasModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class CervantesManifest(_NoExtrasModel):
    """Root of `cervantes.yaml` version 1."""

    version: int = Field(default=1, ge=1, le=1)
    kind: JobKind
    image: str = Field(min_length=1)  # alias into runtime catalog, never a direct ref
    dataset: str | None = None  # must be in the allowed list at validation time
    entrypoint: str = Field(min_length=1, max_length=256)
    params: Mapping[str, Any] = Field(default_factory=dict)
    resources: ResourceSpec
    max_runtime_minutes: int = Field(ge=1)
    checkpoints: Sequence[str] = Field(default_factory=list, max_length=5)
    outputs: Sequence[str] = Field(default_factory=list, max_length=32)

    @field_validator("image")
    @classmethod
    def _image_is_alias(cls, v: str) -> str:
        # Aliases are `[a-z0-9-]` only; any ':', '/', '@' or registry look-alike
        # is a direct image reference, which is forbidden.
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", v):
            raise ManifestError(
                f"image must be a runtime catalog alias, got direct reference: {v!r}"
            )
        return v

    @field_validator("entrypoint")
    @classmethod
    def _entrypoint_path(cls, v: str) -> str:
        _check_relative_path(v)
        return v

    @field_validator("dataset")
    @classmethod
    def _dataset_label(cls, v: str | None) -> str | None:
        if v is None:
            return v
        if not re.fullmatch(r"[a-z0-9][a-z0-9._/-]{0,127}", v) or ".." in v:
            raise ManifestError(f"dataset must be an allow-list label: {v!r}")
        return v

    @field_validator("params")
    @classmethod
    def _params_scalar(cls, v: Mapping[str, Any]) -> Mapping[str, Any]:
        for key, val in v.items():
            if not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", key):
                raise ManifestError(f"params key not allowed: {key!r}")
            if not isinstance(val, (str, int, float, bool)) or val is None:
                raise ManifestError(
                    f"params[{key!r}] must be scalar (str/int/float/bool), got {type(val).__name__}"
                )
            if isinstance(val, str) and len(val) > 256:
                raise ManifestError(f"params[{key!r}] string too long")
        return v

    @field_validator("checkpoints", "outputs")
    @classmethod
    def _paths_relative(cls, v: Sequence[str]) -> Sequence[str]:
        for p in v:
            _check_relative_path(p)
        return v

    @model_validator(mode="after")
    def _limits(self) -> Self:
        cap = (
            MAX_RUNTIME_SMOKE_MINUTES
            if self.kind is JobKind.SMOKE
            else MAX_RUNTIME_TRAINING_MINUTES
        )
        if self.max_runtime_minutes > cap:
            raise ManifestError(
                f"max_runtime_minutes {self.max_runtime_minutes} > {cap} for kind {self.kind.value}"
            )
        return self


def _check_relative_path(p: str) -> None:
    if not p or len(p) > 256:
        raise ManifestError(f"path empty or too long: {p!r}")
    if not _PATH_RE.fullmatch(p):
        raise ManifestError(f"path has disallowed characters: {p!r}")
    parts = PurePosixPath(p).parts
    if p.startswith("/") or ".." in parts or "*" in p:
        raise ManifestError(f"path must be relative, traversal-free, non-absolute: {p!r}")
    if p.endswith("/"):
        raise ManifestError(f"path must not end with '/': {p!r}")


def parse_manifest(raw: bytes | str) -> CervantesManifest:
    """Parse and validate a manifest. Raises ManifestError on any violation."""
    if isinstance(raw, bytes):
        if len(raw) > MANIFEST_MAX_BYTES:
            raise ManifestError(
                f"manifest exceeds {MANIFEST_MAX_BYTES} bytes: {len(raw)}"
            )
        try:
            raw = raw.decode("utf-8")
        except UnicodeDecodeError as e:
            raise ManifestError("manifest must be UTF-8") from e
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as e:
        raise ManifestError(f"manifest is not valid JSON: {e}") from e
    try:
        return CervantesManifest.model_validate(data)
    except ManifestError:
        raise
    except Exception as e:  # pydantic ValidationError and friends
        raise ManifestError(str(e)) from e


def manifest_hash(manifest: CervantesManifest) -> str:
    """Stable sha256 over the normalized (sorted-keys) manifest JSON."""
    normalized = json.dumps(
        manifest.model_dump(mode="json", exclude_none=True),
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(normalized.encode()).hexdigest()
