"""Users: identity, roles, quotas, local suspension."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel
from sqlalchemy import select

from cervantes_compute.api.deps import require_capability
from cervantes_compute.db.models import Principal
from cervantes_compute.security import Capability

router = APIRouter(tags=["users"], prefix="/users")


@router.get("")
async def list_users(
    request: Request, _identity=Depends(require_capability(Capability.USERS_VIEW))
) -> dict[str, object]:
    async with request.app.state.sessions() as db:
        rows = (await db.scalars(select(Principal))).all()
    return {
        "users": [
            {
                "discord_id": p.discord_id,
                "display_name": p.display_name,
                "suspended": p.suspended,
                "last_login_at": p.last_login_at.isoformat() if p.last_login_at else None,
            }
            for p in rows
        ]
    }


class SuspendBody(BaseModel):
    suspended: bool


@router.post("/{discord_id}/suspend")
async def set_suspended(
    discord_id: str,
    body: SuspendBody,
    request: Request,
    _identity=Depends(require_capability(Capability.USERS_SUSPEND)),
) -> dict[str, object]:
    async with request.app.state.sessions() as db:
        rows = (
            await db.scalars(select(Principal).where(Principal.discord_id == discord_id))
        ).all()
        if not rows:
            raise HTTPException(status_code=404, detail="user not found")
        for p in rows:
            p.suspended = body.suspended
        await db.commit()
    return {"discord_id": discord_id, "suspended": body.suspended}
