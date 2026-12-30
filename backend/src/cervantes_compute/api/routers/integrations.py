"""Integrations status + non-destructive test-connection."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Request

from cervantes_compute.api.deps import require_capability
from cervantes_compute.security import Capability

router = APIRouter(tags=["integrations"], prefix="/integrations")


@router.get("")
async def status(
    request: Request, _identity=Depends(require_capability(Capability.CONFIG_READ))
) -> dict[str, object]:
    s = request.app.state.settings
    return {
        "clearml": {
            "api_host": s.clearml_api_host,
            "configured": bool(s.clearml_api_access_key),
            "mode": "simulated" if s.simulation_mode else "live",
        },
        "discord": {
            "client_id_set": bool(s.discord_client_id),
            "guild_id_set": bool(s.discord_guild_id),
            "redirect_uri": s.discord_oauth_redirect_uri,
        },
        "github": {
            "app_id_set": bool(s.github_app_id),
            "installation_id_set": bool(s.github_app_installation_id),
        },
    }


@router.post("/test-connection")
async def test_connection(
    request: Request, _identity=Depends(require_capability(Capability.INTEGRATIONS_TEST))
) -> dict[str, object]:
    """Non-destructive: auth, queues, workers, tasks, fileserver, compatibility."""
    result = await request.app.state.execution.test_connection()
    result["destructive"] = False
    return result
