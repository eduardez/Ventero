"""Health and readiness."""

from __future__ import annotations

from fastapi import APIRouter, Request

router = APIRouter(tags=["health"])


@router.get("/health/live")
async def live() -> dict[str, str]:
    return {"status": "live"}


@router.get("/health/ready")
async def ready(request: Request) -> dict[str, object]:
    settings = request.app.state.settings
    return {
        "status": "ready",
        "app_env": settings.app_env.value,
        "simulation_mode": settings.simulation_mode,
    }


@router.get("/metrics")
async def metrics() -> str:
    from prometheus_client import generate_latest

    return generate_latest().decode()
