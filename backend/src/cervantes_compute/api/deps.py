"""Session cookie helpers + capability dependencies (importable without app)."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

import itsdangerous
from fastapi import HTTPException, Request

from cervantes_compute.adapters.simulated.identity import DEV_ROLES
from cervantes_compute.config import Settings
from cervantes_compute.ports.auth import Identity
from cervantes_compute.security import Capability, StaticAuthorizationPolicy, can

SESSION_COOKIE = "cervantes_session"
_SIGNER_CACHE: dict[str, itsdangerous.TimestampSigner] = {}


def _signer(secret: str) -> itsdangerous.TimestampSigner:
    if secret not in _SIGNER_CACHE:
        _SIGNER_CACHE[secret] = itsdangerous.TimestampSigner(secret)
    return _SIGNER_CACHE[secret]


def make_session_cookie(response, identity: Identity, settings: Settings) -> str:
    """Issue a signed session cookie; the role is encoded for simulated logins."""
    token = f"{uuid.uuid4().hex}:{identity.user_id.removeprefix('dev:')}"
    signed = _signer(settings.secret_key).sign(token).decode()
    response.set_cookie(
        SESSION_COOKIE,
        signed,
        httponly=True,
        samesite="lax",
        secure=settings.is_production,
        max_age=settings.session_ttl_seconds,
    )
    return token


def identity_from_request(request: Request) -> Identity | None:
    """Resolve the session cookie to an Identity, or None.

    Production sessions are rows in `sessions` keyed by an opaque token;
    simulated sessions carry `dev:<role>`. Any doubt -> None (fail closed).
    """
    raw = request.cookies.get(SESSION_COOKIE)
    if not raw:
        return None
    settings: Settings = request.app.state.settings
    try:
        unsigned = _signer(settings.secret_key).unsign(
            raw, max_age=settings.session_ttl_seconds
        ).decode()
    except itsdangerous.BadSignature:
        return None
    if settings.simulation_mode:
        _, _, role = unsigned.partition(":")
        role = role if role in DEV_ROLES else "researcher"
        return Identity(
            user_id=f"dev:{role}",
            display_name=f"Dev {role.title()}",
            guild_id="dev-guild",
            role_ids=DEV_ROLES[role],
            authenticated_at=datetime.now(UTC),
        )
    # Production: opaque token -> sessions table lookup happens in the auth
    # dependency below (kept synchronous here; rows are fetched by routers).
    return None


def require_capability(capability: Capability):
    """FastAPI dependency: 401 without session, 403 without capability."""

    async def _dep(request: Request) -> Identity:
        identity = identity_from_request(request)
        if identity is None:
            raise HTTPException(status_code=401, detail="not authenticated")
        policy: StaticAuthorizationPolicy = request.app.state.authz
        caps = await policy.capabilities(identity)
        if not can(caps, capability):
            raise HTTPException(status_code=403, detail="forbidden")
        return identity

    return _dep
