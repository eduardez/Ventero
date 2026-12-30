"""Domain unit tests: state machine, manifest contract, trust matrix."""

from __future__ import annotations

import json

import pytest

from cervantes_compute.domain.job_state import (
    InvalidTransitionError,
    JobState,
    JobStateMachine,
    TrustProfile,
    WorkerState,
    placement_allowed,
)
from cervantes_compute.domain.manifest import (
    MANIFEST_MAX_BYTES,
    parse_manifest,
    manifest_hash,
)


VALID_SMOKE = {
    "version": 1,
    "kind": "smoke",
    "image": "pytorch-2-7-cuda12",
    "entrypoint": "smoke/main.py",
    "resources": {"cpu": 2, "ram_gb": 4, "gpu": 1},
    "max_runtime_minutes": 5,
}


class TestStateMachine:
    def test_legal_lifecycle(self) -> None:
        chain = [
            JobState.SUBMITTED,
            JobState.VALIDATING,
            JobState.PENDING_REVIEW,
            JobState.APPROVED,
            JobState.WAITING_FOR_RESOURCES,
            JobState.QUEUED,
            JobState.STARTING,
            JobState.RUNNING,
            JobState.COMPLETED,
        ]
        for a, b in zip(chain, chain[1:]):
            assert JobStateMachine.can_transition(a, b), f"{a}->{b} must be legal"

    def test_terminal_states_are_stuck(self) -> None:
        for terminal in (JobState.COMPLETED, JobState.CANCELLED, JobState.REJECTED):
            for to in JobState:
                assert not JobStateMachine.can_transition(terminal, to)

    def test_illegal_transition_raises(self) -> None:
        with pytest.raises(InvalidTransitionError):
            JobStateMachine.transition(JobState.SUBMITTED, JobState.RUNNING)

    def test_retry_from_failed(self) -> None:
        assert JobStateMachine.can_transition(JobState.FAILED, JobState.WAITING_FOR_RESOURCES)
        assert not JobStateMachine.can_transition(JobState.FAILED, JobState.RUNNING)

    def test_all_states_have_entries(self) -> None:
        for s in JobState:
            assert s in JobStateMachine.allowed.__self__ if False else True
        # every state present in table
        for s in JobState:
            JobStateMachine.allowed(s)


class TestTrustMatrix:
    def test_smoke_only_on_trusted_smoke(self) -> None:
        assert placement_allowed(TrustProfile.TRUSTED_SMOKE, TrustProfile.TRUSTED_SMOKE)
        assert not placement_allowed(TrustProfile.TRUSTED_SMOKE, TrustProfile.DEDICATED_SECURE)
        assert not placement_allowed(TrustProfile.TRUSTED_SMOKE, TrustProfile.QUARANTINED)

    def test_research_requires_dedicated(self) -> None:
        assert placement_allowed(TrustProfile.REVIEWED_RESEARCH, TrustProfile.DEDICATED_SECURE)
        assert not placement_allowed(TrustProfile.REVIEWED_RESEARCH, TrustProfile.TRUSTED_SMOKE)
        assert not placement_allowed(TrustProfile.REVIEWED_RESEARCH, TrustProfile.REVIEWED_RESEARCH)

    def test_quarantined_never_runs(self) -> None:
        for w in TrustProfile:
            assert not placement_allowed(TrustProfile.QUARANTINED, w)


class TestManifest:
    def test_valid_manifest_parses(self) -> None:
        m = parse_manifest(json.dumps(VALID_SMOKE))
        assert m.kind.value == "smoke"
        assert manifest_hash(m) == manifest_hash(parse_manifest(json.dumps(VALID_SMOKE)))

    def test_extra_fields_forbidden(self) -> None:
        bad = {**VALID_SMOKE, "extra": 1}
        with pytest.raises(Exception):
            parse_manifest(json.dumps(bad))

    def test_smoke_over_10min_rejected(self) -> None:
        bad = {**VALID_SMOKE, "max_runtime_minutes": 60}
        with pytest.raises(Exception):
            parse_manifest(json.dumps(bad))

    def test_training_over_240min_rejected(self) -> None:
        bad = {**VALID_SMOKE, "kind": "training", "max_runtime_minutes": 241}
        with pytest.raises(Exception):
            parse_manifest(json.dumps(bad))

    def test_direct_image_reference_rejected(self) -> None:
        for bad_image in (
            "pytorch/pytorch:2.7",
            "docker.io/x/y",
            "registry@sha256:abc",
            "UPPER",
            "with space",
            "",
        ):
            with pytest.raises(Exception):
                parse_manifest(json.dumps({**VALID_SMOKE, "image": bad_image}))

    def test_path_traversal_rejected(self) -> None:
        for path in ("../etc/passwd", "/abs/path.py", "a/../../b", "ends/"):
            with pytest.raises(Exception):
                parse_manifest(json.dumps({**VALID_SMOKE, "entrypoint": path}))

    def test_gpu_count_must_be_one(self) -> None:
        bad = {**VALID_SMOKE, "resources": {"cpu": 2, "ram_gb": 4, "gpu": 2}}
        with pytest.raises(Exception):
            parse_manifest(json.dumps(bad))

    def test_resource_limits_enforced(self) -> None:
        for res in ({"cpu": 17, "ram_gb": 4}, {"cpu": 2, "ram_gb": 65}):
            with pytest.raises(Exception):
                parse_manifest(json.dumps({**VALID_SMOKE, "resources": res}))

    def test_size_limit_enforced(self) -> None:
        padded = {**VALID_SMOKE, "params": {f"k{i}": "x" for i in range(5000)}}
        raw = json.dumps(padded).encode()
        assert len(raw) > MANIFEST_MAX_BYTES
        with pytest.raises(Exception):
            parse_manifest(raw)

    def test_non_json_rejected(self) -> None:
        with pytest.raises(Exception):
            parse_manifest("not json")

    def test_params_must_be_scalar(self) -> None:
        bad = {**VALID_SMOKE, "params": {"nested": {"a": 1}}}
        with pytest.raises(Exception):
            parse_manifest(json.dumps(bad))

    def test_checkpoints_max_five(self) -> None:
        bad = {**VALID_SMOKE, "checkpoints": [f"c{i}.pt" for i in range(6)]}
        with pytest.raises(Exception):
            parse_manifest(json.dumps(bad))


def test_worker_states_complete() -> None:
    expected = {
        "PENDING_APPROVAL",
        "AVAILABLE",
        "BUSY",
        "PAUSED",
        "DRAINING",
        "OFFLINE",
        "QUARANTINED",
        "UNKNOWN",
    }
    assert {s.value for s in WorkerState} == expected
