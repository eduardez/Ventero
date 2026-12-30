"""Auth: dev-login (simulation) / Discord OAuth2 (production)."""

from __future__ import annotations

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel

from cervantes_compute.api.deps import SESSION_COOKIE, identity_from_request, make_session_cookie
from cervantes_compute.config import get_settings

router = APIRouter(tags=["auth"])


class WhoAmI(BaseModel):
    user_id: str
    display_name: str
    role_ids: tuple[str, ...]
    simulated: bool
    simulation_mode: bool


@router.get("/auth/login")
async def login(request: Request) -> dict[str, str]:
    """Start the OAuth2 flow. In simulation this documents dev-login."""
    settings = request.app.state.settings
    provider = request.app.state.identity_provider
    if settings.simulation_mode:
        return {
            "mode": "simulation",
            "dev_login": "/api/v1/auth/dev-login?role=admin",
            "roles": "admin,reviewer,researcher,outsider",
        }
    url = await provider.login_url(state="static-state-value")
    return {"mode": "oauth2", "authorize_url": url}


@router.get("/auth/dev-login")
async def dev_login(role: str, request: Request, response: Response) -> dict[str, str]:
    """Simulation-only login by role. Disabled (404) outside SIMULATION_MODE."""
    settings = request.app.state.settings
    if not settings.simulation_mode:
        from fastapi import HTTPException

        raise HTTPException(status_code=404, detail="dev login requires SIMULATION_MODE")
    provider = request.app.state.identity_provider
    identity = await provider.exchange(role, state="")
    make_session_cookie(response, identity, settings)
    return {"status": "ok", "user_id": identity.user_id}


@router.get("/auth/logout")
async def logout(request: Request, response: Response) -> dict[str, str]:
    response.delete_cookie(SESSION_COOKIE)
    return {"status": "ok"}


@router.get("/auth/whoami")
async def whoami(request: Request) -> WhoAmI:
    identity = identity_from_request(request)
    settings = request.app.state.settings
    if identity is None:
        from fastapi import HTTPException

        raise HTTPException(status_code=401, detail="not authenticated")
    return WhoAmI(
        user_id=identity.user_id,
        display_name=identity.display_name,
        role_ids=identity.role_ids,
        simulated=identity.is_simulated,
        simulation_mode=settings.simulation_mode,
    )
