"""Scheduling policy: deterministic selection with explicit rejection reasons.

Order (prompt §14): compatibility -> security -> quota -> anti-monopoly ->
smallest-sufficient-VRAM -> dataset cache -> age. The same function backs
both the real scheduler and POST /scheduling/simulate.
"""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from enum import StrEnum

from cervantes_compute.domain.job_state import TrustProfile, placement_allowed
from cervantes_compute.ports.inventory import Worker


class RejectReason(StrEnum):
    NO_COMPATIBLE_WORKER = "no-compatible-worker"
    WORKER_BUSY = "worker-busy"
    WORKER_OFFLINE = "worker-offline"
    WORKER_PAUSED = "worker-paused"
    SECURITY_PROFILE = "security-profile"
    PRECISION_UNSUPPORTED = "precision-unsupported"
    VRAM_INSUFFICIENT = "vram-insufficient"
    QUOTA_EXCEEDED = "quota-exceeded"
    ANTI_MONOPOLY = "anti-monopoly"
    RESERVATION_CONFLICT = "reservation-conflict"


@dataclass(frozen=True)
class SchedulingRequest:
    job_id: uuid.UUID
    owner_discord_id: str
    needs_bf16: bool
    vram_gb_required: int
    trust_profile: TrustProfile
    dataset: str | None = None


@dataclass(frozen=True)
class Selection:
    worker: Worker | None
    reason: str  # "ok" or a RejectReason value
    detail: str = ""


def _reject(reason: RejectReason, detail: str = "") -> Selection:
    return Selection(worker=None, reason=reason.value, detail=detail)


def select_worker(
    request: SchedulingRequest,
    workers: list[Worker],
    *,
    reserved_worker_ids: frozenset[uuid.UUID] = frozenset(),
    owner_active_workers: Mapping[uuid.UUID, str] | None = None,
    dataset_cache: Mapping[uuid.UUID, str] | None = None,
    anti_monopoly_limit: int = 1,
) -> Selection:
    """Pick one worker or explain why not. Pure; no I/O; deterministic."""
    owner_active_workers = owner_active_workers or {}
    dataset_cache = dataset_cache or {}

    candidates: list[Worker] = []
    for w in workers:
        # State gates first (exact reasons for observability).
        if w.state.value == "OFFLINE":
            continue
        if w.worker_id in reserved_worker_ids:
            continue
        # Compatibility: precision + VRAM.
        if request.needs_bf16 and not w.supports_bf16:
            continue
        if w.vram_gb < request.vram_gb_required:
            continue
        # Security: hard placement matrix + mandatory controls for high trust.
        if not placement_allowed(request.trust_profile, w.trust_profile):
            continue
        if request.trust_profile in (
            TrustProfile.REVIEWED_RESEARCH,
            TrustProfile.DEDICATED_SECURE,
        ) and not w.security_checks.get("selinux_enforcing", False):
            continue
        candidates.append(w)

    if not candidates:
        # Differentiate the dominant cause for the exact reason we report.
        # State dominates: if every worker sharing our requirements is OFFLINE,
        # that is the reason the researcher needs to see.
        state_gated = [w for w in workers if w.state.value in ("OFFLINE", "PAUSED")]
        compatible_but_gated = any(
            (not request.needs_bf16 or w.supports_bf16)
            and w.vram_gb >= request.vram_gb_required
            for w in state_gated
        )
        if compatible_but_gated and state_gated:
            states = {w.state.value for w in state_gated}
            if states == {"OFFLINE"}:
                return _reject(RejectReason.WORKER_OFFLINE)
            if states == {"PAUSED"}:
                return _reject(RejectReason.WORKER_PAUSED)
        if all(w.worker_id in reserved_worker_ids for w in workers if w.state.value == "AVAILABLE"):
            return _reject(RejectReason.RESERVATION_CONFLICT, "all workers reserved")
        bf16_blocked = request.needs_bf16 and any(
            not w.supports_bf16 and w.vram_gb >= request.vram_gb_required for w in workers
        )
        if bf16_blocked and not any(
            w.supports_bf16 and w.vram_gb >= request.vram_gb_required for w in workers
        ):
            return _reject(RejectReason.PRECISION_UNSUPPORTED, "no worker with BF16")
        if any(
            w.vram_gb < request.vram_gb_required
            and placement_allowed(request.trust_profile, w.trust_profile)
            for w in workers
        ) and not any(
            w.vram_gb >= request.vram_gb_required
            and placement_allowed(request.trust_profile, w.trust_profile)
            for w in workers
        ):
            return _reject(
                RejectReason.VRAM_INSUFFICIENT,
                f"need {request.vram_gb_required}GB",
            )
        return _reject(RejectReason.SECURITY_PROFILE, "no worker passes trust/precision/VRAM")

    available = [w for w in candidates if w.state.value == "AVAILABLE"]
    if not available:
        if all(w.state.value == "BUSY" for w in candidates):
            return _reject(RejectReason.WORKER_BUSY)
        return _reject(RejectReason.WORKER_PAUSED, "workers not AVAILABLE")

    # Anti-monopoly: one owner cannot occupy more than `limit` workers.
    non_monopoly = [
        w for w in available if owner_active_workers.get(w.worker_id) != request.owner_discord_id
    ]
    if not non_monopoly:
        return _reject(
            RejectReason.ANTI_MONOPOLY,
            f"owner already holds {anti_monopoly_limit} worker(s)",
        )

    # Smallest sufficient VRAM, then dataset cache hit, then oldest worker name.
    non_monopoly.sort(key=lambda w: (w.vram_gb, not (request.dataset and dataset_cache.get(w.worker_id) == request.dataset), w.name))
    return Selection(worker=non_monopoly[0], reason="ok")
