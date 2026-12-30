"""Simulated identity provider (SIMULATION_MODE only, dev login by role)."""

from __future__ import annotations

from datetime import UTC, datetime

from cervantes_compute.ports.auth import Identity, IdentityProvider

DEV_ROLES: dict[str, tuple[str, ...]] = {
    "admin": ("role-admin",),
    "reviewer": ("role-reviewer",),
    "researcher": ("role-researcher",),
    "outsider": (),  # guild member without platform roles
}


class SimulatedIdentityProvider(IdentityProvider):
    """Dev login: user picks a role; identity is `dev:<role>`.

    Only available when SIMULATION_MODE; the app refuses to start in
    production when this provider is selected (config invariant).
    """

    async def login_url(self, state: str) -> str:
        return f"/api/v1/auth/dev-login?role=admin&state={state}"

    async def exchange(self, code: str, state: str) -> Identity:
        # code is the chosen role name; state unused in simulation.
        role = code if code in DEV_ROLES else "researcher"
        return Identity(
            user_id=f"dev:{role}",
            display_name=f"Dev {role.title()}",
            guild_id="dev-guild",
            role_ids=DEV_ROLES[role],
            authenticated_at=datetime.now(UTC),
        )

    async def revalidate(self, identity: Identity) -> Identity | None:
        # Simulated roles never expire; production revalidates via Discord.
        return identity
