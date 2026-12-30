"""Granular RBAC. Fail closed: unknown role -> no capabilities.

Capabilities (prompt §7, operational mapping Discord Role ID -> caps in DB).
"""

from __future__ import annotations

from collections.abc import Mapping
from enum import StrEnum

from cervantes_compute.ports.auth import AuthorizationPolicy, Identity


class Capability(StrEnum):
    # job lifecycle
    JOB_CREATE = "job:create"
    JOB_CANCEL_OWN = "job:cancel-own"
    JOB_CANCEL_ANY = "job:cancel-any"
    JOB_RETRY_OWN = "job:retry-own"
    JOB_RETRY_ANY = "job:retry-any"
    JOB_VIEW_ANY = "job:view-any"
    # review
    REVIEW_APPROVE = "review:approve"
    REVIEW_REJECT = "review:reject"
    # workers
    WORKER_VIEW = "worker:view"
    WORKER_APPROVE = "worker:approve"
    WORKER_PAUSE = "worker:pause"
    WORKER_RESUME = "worker:resume"
    WORKER_DRAIN = "worker:drain"
    WORKER_QUARANTINE = "worker:quarantine"
    # platform
    QUEUE_VIEW = "queue:view"
    SCHEDULER_SIMULATE = "scheduler:simulate"
    SCHEDULER_DISPATCH = "scheduler:dispatch"
    CONFIG_READ = "config:read"
    CONFIG_WRITE = "config:write"
    USERS_VIEW = "users:view"
    USERS_SUSPEND = "users:suspend"
    AUDIT_VIEW = "audit:view"
    INTEGRATIONS_TEST = "integrations:test"
    PLAYGROUND_USE = "playground:use"
    METRICS_VIEW = "metrics:view"


DEFAULT_ROLE_MAPPING: Mapping[str, tuple[Capability, ...]] = {
    "role-admin": tuple(Capability),  # all
    "role-reviewer": (
        Capability.JOB_VIEW_ANY,
        Capability.REVIEW_APPROVE,
        Capability.REVIEW_REJECT,
        Capability.WORKER_VIEW,
        Capability.QUEUE_VIEW,
        Capability.AUDIT_VIEW,
        Capability.METRICS_VIEW,
    ),
    "role-researcher": (
        Capability.JOB_CREATE,
        Capability.JOB_CANCEL_OWN,
        Capability.JOB_RETRY_OWN,
        Capability.WORKER_VIEW,
        Capability.QUEUE_VIEW,
        Capability.SCHEDULER_SIMULATE,
        Capability.PLAYGROUND_USE,
    ),
}

# Simulated dev identities map by role name.
_DEV_CAPS: Mapping[str, tuple[Capability, ...]] = {
    "admin": tuple(Capability),
    **{r: DEFAULT_ROLE_MAPPING[f"role-{r}"] for r in ("reviewer", "researcher")},
    "outsider": (),
}


class StaticAuthorizationPolicy(AuthorizationPolicy):
    """Maps identities to capabilities via the Discord role mapping.

    In production the mapping comes from operational config (DB table
    `config_revisions`); this class takes it as a constructor argument.
    Unknown roles contribute nothing. Discord being down means
    revalidation returns None -> deny (fail closed) — handled by callers.
    """

    def __init__(self, role_mapping: Mapping[str, tuple[str, ...]] | None = None) -> None:
        resolved: dict[str, tuple[str, ...]] = {}
        source = role_mapping or DEFAULT_ROLE_MAPPING
        for role_id, caps in source.items():
            if role_id.startswith("role-"):  # dev mapping by name
                resolved[role_id] = tuple(caps)
            else:  # production Discord Role ID; caps are plain strings
                resolved[role_id] = tuple(caps)
        self._role_mapping = resolved

    async def capabilities(self, identity: Identity) -> frozenset[str]:
        if identity.is_simulated:
            role = identity.user_id.removeprefix("dev:")
            return frozenset(_DEV_CAPS.get(role, ()))
        caps: set[str] = set()
        for role_id in identity.role_ids:
            caps.update(self._role_mapping.get(role_id, ()))
        return frozenset(caps)

    async def role_mapping(self) -> Mapping[str, tuple[str, ...]]:
        return self._role_mapping


def can(caps: frozenset[str], capability: Capability) -> bool:
    return capability.value in caps
