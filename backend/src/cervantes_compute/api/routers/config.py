"""Operational config: versioned GET/PUT with diff and rollback."""

from __future__ import annotations

import json

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel
from sqlalchemy import select

from cervantes_compute.api.deps import require_capability
from cervantes_compute.db.models import ConfigRevision
from cervantes_compute.security import Capability

router = APIRouter(tags=["config"], prefix="/config")


@router.get("")
async def get_config(
    request: Request, _identity=Depends(require_capability(Capability.CONFIG_READ))
) -> dict[str, object]:
    async with request.app.state.sessions() as db:
        latest = (
            await db.scalars(select(ConfigRevision).order_by(ConfigRevision.revision.desc()).limit(1))
        ).first()
    if latest is None:
        return {"revision": 0, "config": {}, "note": "no revisions yet"}
    return {
        "revision": latest.revision,
        "config": json.loads(latest.config_json),
        "author": latest.author_discord_id,
        "diff_note": latest.diff_note,
        "created_at": latest.created_at.isoformat(),
    }


class ConfigPut(BaseModel):
    config: dict[str, object]
    diff_note: str = ""


@router.put("")
async def put_config(
    body: ConfigPut,
    request: Request,
    identity=Depends(require_capability(Capability.CONFIG_WRITE)),
) -> dict[str, object]:
    async with request.app.state.sessions() as db:
        latest = (
            await db.scalars(select(ConfigRevision).order_by(ConfigRevision.revision.desc()).limit(1))
        ).first()
        if latest is not None and json.loads(latest.config_json) == body.config:
            raise HTTPException(status_code=409, detail="config unchanged")
        rev = ConfigRevision(
            author_discord_id=identity.user_id,
            config_json=json.dumps(body.config, sort_keys=True),
            diff_note=body.diff_note,
        )
        db.add(rev)
        await db.commit()
        revision = rev.revision
    return {"revision": revision, "status": "ok", "author": identity.user_id}


@router.get("/history")
async def config_history(
    request: Request, _identity=Depends(require_capability(Capability.CONFIG_READ))
) -> dict[str, object]:
    async with request.app.state.sessions() as db:
        rows = (
            await db.scalars(select(ConfigRevision).order_by(ConfigRevision.revision.desc()).limit(50))
        ).all()
    return {
        "revisions": [
            {
                "revision": r.revision,
                "author": r.author_discord_id,
                "diff_note": r.diff_note,
                "created_at": r.created_at.isoformat(),
                "config": json.loads(r.config_json),
            }
            for r in rows
        ]
    }


@router.post("/rollback/{revision}")
async def rollback(
    revision: int,
    request: Request,
    identity=Depends(require_capability(Capability.CONFIG_WRITE)),
) -> dict[str, object]:
    async with request.app.state.sessions() as db:
        target = await db.get(ConfigRevision, revision)
        if target is None:
            raise HTTPException(status_code=404, detail="revision not found")
        rev = ConfigRevision(
            author_discord_id=identity.user_id,
            config_json=target.config_json,
            diff_note=f"rollback to revision {revision}",
        )
        db.add(rev)
        await db.commit()
        new_rev = rev.revision
    return {"revision": new_rev, "rolled_back_to": revision, "status": "ok"}
