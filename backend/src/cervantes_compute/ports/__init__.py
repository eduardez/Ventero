"""Ports (hexagonal): abstract capabilities the domain needs.

No implementations in this package; adapters live in `adapters/`.
"""

from cervantes_compute.ports.auth import (
    AuthorizationPolicy,
    Identity,
    IdentityProvider,
)
from cervantes_compute.ports.execution import (
    ArtifactRef,
    ExecutionBackend,
    ExecutionHandle,
    ExecutionStatus,
)
from cervantes_compute.ports.inventory import Worker, WorkerInventory
from cervantes_compute.ports.notifications import NotificationProvider
from cervantes_compute.ports.source_code import ResolvedSource, SourceCodeProvider
from cervantes_compute.ports.storage import ArtifactStorage

__all__ = [
    "ArtifactRef",
    "ArtifactStorage",
    "AuthorizationPolicy",
    "ExecutionBackend",
    "ExecutionHandle",
    "ExecutionStatus",
    "Identity",
    "IdentityProvider",
    "NotificationProvider",
    "ResolvedSource",
    "SourceCodeProvider",
    "Worker",
    "WorkerInventory",
]
