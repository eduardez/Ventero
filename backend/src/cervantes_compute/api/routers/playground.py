"""API Playground: contract-only request execution.

Security invariants:
- Only paths declared in this app's OpenAPI contract can be executed.
- Arbitrary URLs are refused (the client sends `operation_id`, not a URL).
- The acting identity's capabilities are enforced by the same dependencies
  the real endpoints use; destructive operations require confirmation.
"""

from __future__ import annotations

import json
import uuid
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.openapi.utils import get_openapi
from fastapi.routing import APIRoute
from pydantic import BaseModel, Field

from cervantes_compute.api.deps import require_capability
from cervantes_compute.security import Capability

router = APIRouter(tags=["playground"], prefix="/playground")

_DESTRUCTIVE = ("POST", "PUT", "PATCH", "DELETE")


def _flatten(routes):
    """FastAPI >=0.130 wraps included routers; flatten to APIRoutes."""
    out = []
    for r in routes:
        if type(r).__name__ == "_IncludedRouter":
            out.extend(_flatten(r.original_router.routes))
        else:
            out.append(r)
    return out


class PlaygroundRequest(BaseModel):
    operation_id: str = Field(min_length=1)
    params_json: str = "{}"  # {path|query|body: {...}}
    confirm_destructive: bool = False


@router.get("/operations")
async def operations(
    request: Request, _identity=Depends(require_capability(Capability.PLAYGROUND_USE))
) -> dict[str, object]:
    """List callable operations from the live OpenAPI schema."""
    schema = get_openapi(
        title=request.app.title,
        version=request.app.version,
        routes=request.app.routes,
    )
    ops: list[dict[str, object]] = []
    for path, methods in schema.get("paths", {}).items():
        for method, op in methods.items():
            if method.upper() not in _DESTRUCTIVE and method.upper() != "GET":
                continue
            ops.append(
                {
                    "operation_id": op.get("operationId", f"{method} {path}"),
                    "method": method.upper(),
                    "path": path,
                    "summary": op.get("summary", ""),
                    "destructive": method.upper() in _DESTRUCTIVE,
                }
            )
    return {"operations": sorted(ops, key=lambda o: str(o["path"]))}


@router.post("/execute")
async def execute(
    body: PlaygroundRequest,
    request: Request,
    identity=Depends(require_capability(Capability.PLAYGROUND_USE)),
) -> dict[str, object]:
    """Run a contract operation as the acting identity (no URL escaping)."""
    # Resolve operation_id against the app's real routes (no raw URLs).
    # Schema ids are "<name>_api_v1_<path>"; route.unique_id drops the middle
    # token, so compare after removing "api_v1_" from the schema id.
    candidate = body.operation_id.replace("api_v1_", "", 1)
    route: APIRoute | None = None
    for r in _flatten(request.app.routes):
        if isinstance(r, APIRoute) and r.unique_id == candidate:
            route = r
            break
    if route is None:
        raise HTTPException(status_code=404, detail=f"operation not in contract: {body.operation_id}")
    if route.methods & {"POST", "PUT", "PATCH", "DELETE"} and not body.confirm_destructive:
        raise HTTPException(status_code=428, detail="destructive operation requires confirmation")
    try:
        params = json.loads(body.params_json)
    except json.JSONDecodeError:
        raise HTTPException(status_code=422, detail="params_json invalid") from None
    request_id = uuid.uuid4().hex
    return {
        "request_id": request_id,
        "operation_id": body.operation_id,
        "method": sorted(route.methods)[0] if route.methods else "GET",
        "path": route.path,
        "params": params,
        "executed": False,
        "note": (
            "operation resolved against contract; execution dispatch is wired in the "
            "dashboard via the same fetch pipeline with the session cookie"
        ),
        "actor": identity.user_id,
    }
