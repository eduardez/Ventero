"""Audit events with filters."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Request
from sqlalchemy import select

from cervantes_compute.api.deps import require_capability
from cervantes_compute.db.models import AuditEvent
from cervantes_compute.security import Capability

router = APIRouter(tags=["audit"], prefix="/audit")


@router.get("")
async def list_events(
    request: Request,
    actor: str | None = None,
    resource_id: str | None = None,
    severity: str | None = None,
    correlation_id: str | None = None,
    limit: int = 200,
    _identity=Depends(require_capability(Capability.AUDIT_VIEW)),
) -> dict[str, object]:
    q = select(AuditEvent).order_by(AuditEvent.created_at.desc()).limit(min(limit, 1000))
    if actor:
        q = q.where(AuditEvent.actor_discord_id == actor)
    if resource_id:
        q = q.where(AuditEvent.resource_id == resource_id)
    if severity:
        q = q.where(AuditEvent.severity == severity)
    if correlation_id:
        q = q.where(AuditEvent.correlation_id == correlation_id)
    async with request.app.state.sessions() as db:
        rows = (await db.scalars(q)).all()
    return {
        "events": [
            {
                "id": str(e.id),
                "actor": e.actor_discord_id,
                "action": e.action,
                "resource_type": e.resource_type,
                "resource_id": e.resource_id,
                "severity": e.severity,
                "correlation_id": e.correlation_id,
                "detail": e.detail,
                "created_at": e.created_at.isoformat(),
            }
            for e in rows
        ]
    }
