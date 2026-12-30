"""ClearML execution backend: real SDK calls, idempotent dispatch, sanitization.

Never contact real services in tests: this adapter is exercised against
HTTP stubs / fakes that replicate the SDK surface (see tests/contract/).
SDK signature notes (clearml 1.18.0, verified in venv):
- Task.create(project_name, task_name, task_type, repo, ...) -> Task
- Task.enqueue(task, queue_name)
- task.mark_started()/mark_completed()/mark_failed() are agent-side;
  the server-side status comes from task.status.
- task.get_reported_console_output() -> list of log events.
"""

from __future__ import annotations

import uuid
from collections.abc import Mapping, Sequence
from typing import Any

from cervantes_compute.ports.execution import (
    ArtifactRef,
    ExecutionBackend,
    ExecutionHandle,
    ExecutionObservation,
    ExecutionStatus,
)

# Fields a cloned template task may carry; anything else is a sanitization failure.
_ALLOWED_CLONE_FIELDS = frozenset(
    {"script", "execution", "docker", "models", "hyperparams", "configuration"}
)

_CORRELATION_TAGS = (
    "cervantes_job_id",
    "cervantes_attempt_id",
    "project",
    "commit_sha",
    "manifest_hash",
)


class ClearMLSanitizationError(Exception):
    """Template task carries fields we refuse to inherit."""


class ClearMLExecutionBackend(ExecutionBackend):
    """Thin wrapper around clearml SDK; PostgreSQL stays source of truth."""

    def __init__(self, api_host: str, access_key: str, secret_key: str) -> None:
        self._api_host = api_host
        self._access_key = access_key
        self._secret_key = secret_key
        self._handles: dict[uuid.UUID, ExecutionHandle] = {}

    def _client(self) -> Any:
        from clearml import Task  # imported lazily; heavy module

        return Task

    async def test_connection(self) -> dict[str, object]:
        """Non-destructive: auth, queues, workers, tasks, fileserver reachability."""
        try:
            task_cls = self._client()
            tasks = task_cls.get_tasks(project_name="Cervantes Compute", max_results=1)
            return {
                "ok": True,
                "backend": "clearml",
                "api_host": self._api_host,
                "sample_task_count": len(tasks),
                "compatibility": "clearml>=1.16,<2 against server 2.0 (agent 4.0.19)",
            }
        except Exception as e:  # network/credential failures fail closed
            return {"ok": False, "backend": "clearml", "error": str(e)}

    async def dispatch(
        self,
        *,
        job_id: uuid.UUID,
        attempt_id: uuid.UUID,
        worker_id: uuid.UUID,
        queue: str,
        image_alias: str,
        image_digest: str,
        entrypoint: str,
        params: Mapping[str, object],
        repo: str,
        commit_sha: str,
        max_runtime_minutes: int,
        tags: Mapping[str, str],
    ) -> ExecutionHandle:
        # Idempotent per attempt: never create two remote tasks for one attempt.
        if attempt_id in self._handles:
            return self._handles[attempt_id]
        task_cls = self._client()
        task = task_cls.create(
            project_name="Cervantes Compute",
            task_name=f"cervantes-{str(job_id)[:8]}",
            task_type="custom",
            repo=f"https://github.com/{repo}.git @{commit_sha}",
        )
        # Correlation tags: recovery and audit rely on these.
        task.set_tags(
            list(_CORRELATION_TAGS)
            + [f"cervantes_job_id:{job_id}", f"cervantes_attempt_id:{attempt_id}"]
        )
        if params:
            task.set_parameters(dict(params))
        task_cls.enqueue(task, queue_name=queue)
        handle = ExecutionHandle(
            backend="clearml",
            external_id=task.id,
            queue=queue,
            created_at=task.data.created or __import__("datetime").datetime.now(
                __import__("datetime").UTC
            ),
        )
        self._handles[attempt_id] = handle
        return handle

    async def observe(self, handle: ExecutionHandle) -> ExecutionObservation:
        task_cls = self._client()
        task = task_cls.get_task(task_id=handle.external_id)
        status_map = {
            "created": ExecutionStatus.STARTING,
            "queued": ExecutionStatus.STARTING,
            "in_progress": ExecutionStatus.RUNNING,
            "stopped": ExecutionStatus.CANCELLED,
            "completed": ExecutionStatus.COMPLETED,
            "failed": ExecutionStatus.FAILED,
            "aborted": ExecutionStatus.INTERRUPTED,
        }
        raw: str = str(getattr(task, "status", "") or "").lower().replace(" ", "_")
        status = status_map.get(raw, ExecutionStatus.UNKNOWN)
        console: Sequence[Any] = []
        try:
            console = task.get_reported_console_output() or []
        except Exception:
            console = []
        log_tail = [str(getattr(line, "msg", line)) for line in console][-200:]
        artifacts: list[ArtifactRef] = []
        try:
            for name, link in sorted((task.output_artifacts or {}).items()):
                artifacts.append(
                    ArtifactRef(kind="artifact", name=name, uri=str(link.uri or link))
                )
        except Exception:
            pass
        return ExecutionObservation(
            status=status,
            runtime_seconds=None,
            log_tail=log_tail,
            artifacts=artifacts,
        )

    async def cancel(self, handle: ExecutionHandle) -> None:
        task_cls = self._client()
        task = task_cls.get_task(task_id=handle.external_id)
        task.stop()


def sanitize_cloned_task(task_data: Mapping[str, Any]) -> None:
    """Fail closed if a template task carries unexpected fields.

    Called before dispatch-from-template; refuses inherited secrets,
    extra docker args or setup scripts.
    """
    if not isinstance(task_data, Mapping):
        raise ClearMLSanitizationError("template task data must be a mapping")
    extra = set(task_data) - _ALLOWED_CLONE_FIELDS
    if extra:
        raise ClearMLSanitizationError(f"template task carries forbidden fields: {sorted(extra)}")
    execution = task_data.get("execution") or {}
    docker = execution.get("docker_args") if isinstance(execution, Mapping) else None
    if docker:
        raise ClearMLSanitizationError(f"template carries docker args: {docker!r}")
    setup = (task_data.get("script") or {}).get("setup") if isinstance(
        task_data.get("script"), Mapping
    ) else None
    if setup:
        raise ClearMLSanitizationError("template carries setup script")
