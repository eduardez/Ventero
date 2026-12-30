"""Identity and authorization ports."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime


@dataclass(frozen=True)
class Identity:
    """Authenticated principal."""

    user_id: str  # Discord user id (or dev:<role> in simulation)
    display_name: str
    guild_id: str
    role_ids: tuple[str, ...]
    authenticated_at: datetime

    @property
    def is_simulated(self) -> bool:
        return self.user_id.startswith("dev:")


class IdentityProvider(ABC):
    """Authenticates principals. Fail closed on any doubt."""

    @abstractmethod
    async def login_url(self, state: str) -> str:
        """OAuth2 authorization URL (or dev-login entry in simulation)."""

    @abstractmethod
    async def exchange(self, code: str, state: str) -> Identity:
        """Exchange OAuth2 code for a validated Identity (guild + roles)."""

    @abstractmethod
    async def revalidate(self, identity: Identity) -> Identity | None:
        """Re-check guild membership and roles; None means deny.

        Implementations must be cheap and cached briefly (TTL ~60s).
        """


class AuthorizationPolicy(ABC):
    """Maps identities to granular capabilities."""

    @abstractmethod
    async def capabilities(self, identity: Identity) -> frozenset[str]:
        """Capabilities granted now; empty set means no privileged ops."""

    @abstractmethod
    async def role_mapping(self) -> Mapping[str, tuple[str, ...]]:
        """Discord Role ID -> capabilities (operational config, from DB)."""
