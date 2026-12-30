"""Scheduling policy unit tests: precision, trust, reservations, anti-monopoly."""

from __future__ import annotations

import uuid

from cervantes_compute.adapters.simulated.inventory import default_workers
from cervantes_compute.domain.job_state import TrustProfile
from cervantes_compute.scheduling.policy import SchedulingRequest, select_worker


def req(**kw) -> SchedulingRequest:
    base = dict(
        job_id=uuid.uuid4(),
        owner_discord_id="u1",
        needs_bf16=False,
        vram_gb_required=4,
        trust_profile=TrustProfile.TRUSTED_SMOKE,
    )
    base.update(kw)
    return SchedulingRequest(**base)


def test_bf16_never_lands_on_gtx1050() -> None:
    ws = default_workers()
    sel = select_worker(
        req(needs_bf16=True, vram_gb_required=4, trust_profile=TrustProfile.REVIEWED_RESEARCH), ws
    )
    assert sel.worker is not None
    assert sel.worker.name != "israfel"
    assert sel.worker.supports_bf16


def test_smoke_prefers_israfel() -> None:
    ws = default_workers()
    sel = select_worker(req(), ws)
    assert sel.worker is not None and sel.worker.name == "israfel"


def test_smallest_sufficient_vram_wins() -> None:
    ws = default_workers()
    sel = select_worker(
        req(needs_bf16=True, vram_gb_required=10, trust_profile=TrustProfile.REVIEWED_RESEARCH), ws
    )
    assert sel.worker is not None
    assert sel.worker.vram_gb == 24  # 3090 (24) beats A100-like (80) if available


def test_reserved_worker_excluded() -> None:
    ws = [w for w in default_workers() if w.name == "israfel"]
    sel = select_worker(req(), ws, reserved_worker_ids=frozenset({ws[0].worker_id}))
    assert sel.worker is None
    assert sel.reason == "reservation-conflict"


def test_offline_only_gives_offline_reason() -> None:
    ws = [w for w in default_workers() if w.name == "offline-4090"]
    # REVIEWED_RESEARCH job is compatible with this worker's profile, so the
    # only blocking factor is its OFFLINE state.
    sel = select_worker(
        req(needs_bf16=True, vram_gb_required=16, trust_profile=TrustProfile.REVIEWED_RESEARCH), ws
    )
    assert sel.reason == "worker-offline"


def test_busy_only_gives_busy_reason() -> None:
    from cervantes_compute.domain.job_state import WorkerState

    ws = [w for w in default_workers() if w.name == "shared-3090"]
    busy = ws[0].__class__(**{**ws[0].__dict__, "state": WorkerState.BUSY})
    sel = select_worker(req(trust_profile=TrustProfile.REVIEWED_RESEARCH, needs_bf16=True, vram_gb_required=16), [busy])
    assert sel.reason == "worker-busy"


def test_anti_monopoly_blocks_second_worker_for_same_owner() -> None:
    from cervantes_compute.domain.job_state import WorkerState

    ws = default_workers()
    w3090 = next(w for w in ws if w.name == "shared-3090")
    # owner u1 already holds the only AVAILABLE compatible worker
    sel = select_worker(
        req(owner_discord_id="u1", needs_bf16=True, vram_gb_required=16,
            trust_profile=TrustProfile.REVIEWED_RESEARCH),
        ws,
        owner_active_workers={w3090.worker_id: "u1"},
    )
    assert sel.worker is None
    assert sel.reason == "anti-monopoly"


def test_dataset_cache_preferred() -> None:
    import dataclasses
    import uuid as _uuid

    ws = default_workers()
    w = next(w for w in ws if w.name == "shared-3090")
    twin = dataclasses.replace(w, worker_id=_uuid.uuid4(), name="twin-3090")
    sel = select_worker(
        req(needs_bf16=True, vram_gb_required=16, trust_profile=TrustProfile.REVIEWED_RESEARCH, dataset="minigolfo-es-v1"),
        [w, twin],
        dataset_cache={twin.worker_id: "minigolfo-es-v1"},
    )
    assert sel.worker is not None and sel.worker.name == "twin-3090"


def test_research_needs_selinux_enforcing() -> None:
    ws = default_workers()
    w = next(x for x in ws if x.name == "shared-3090")
    insecure = w.__class__(**{**w.__dict__, "security_checks": {**w.security_checks, "selinux_enforcing": False}})
    sel = select_worker(
        req(needs_bf16=True, vram_gb_required=16, trust_profile=TrustProfile.REVIEWED_RESEARCH), [insecure]
    )
    assert sel.worker is None
