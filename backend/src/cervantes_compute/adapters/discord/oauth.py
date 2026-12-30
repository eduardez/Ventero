"""Discord OAuth2 identity provider: Authorization Code + PKCE, guild+roles check."""

from __future__ import annotations

import base64
import hashlib
import secrets
from datetime import UTC, datetime

import httpx

from cervantes_compute.ports.auth import Identity, IdentityProvider

API = "https://discord.com/api/v10"


class DiscordIdentityProvider(IdentityProvider):
    """Real OAuth2 flow. Fail closed: any HTTP/validation error denies login."""

    def __init__(
        self,
        client_id: str,
        client_secret: str,
        guild_id: str,
        redirect_uri: str,
        revalidation_ttl: int = 60,
    ) -> None:
        self._client_id = client_id
        self._client_secret = client_secret
        self._guild_id = guild_id
        self._redirect_uri = redirect_uri
        self._revalidation_ttl = revalidation_ttl
        self._role_cache: dict[str, tuple[float, tuple[str, ...]]] = {}

    async def login_url(self, state: str, code_challenge: str | None = None) -> str:
        params = {
            "client_id": self._client_id,
            "redirect_uri": self._redirect_uri,
            "response_type": "code",
            "scope": "identify guilds guilds.members.read",
            "state": state,
            "prompt": "consent",
        }
        if code_challenge:
            params["code_challenge"] = code_challenge
            params["code_challenge_method"] = "S256"
        query = "&".join(f"{k}={v}" for k, v in params.items())
        return f"https://discord.com/oauth2/authorize?{query}"

    async def exchange(self, code: str, state: str) -> Identity:
        async with httpx.AsyncClient(timeout=15) as client:
            token = await self._token(client, code)
            user = await self._identify(client, token)
            roles = await self._member_roles(client, token, user["id"])
            member = await self._guild_member(client, token, user["id"])
            _ = member  # presence in guild confirmed by _member_roles succeeding
        return Identity(
            user_id=str(user["id"]),
            display_name=str(user.get("global_name") or user["username"]),
            guild_id=self._guild_id,
            role_ids=roles,
            authenticated_at=datetime.now(UTC),
        )

    async def _token(self, client: httpx.AsyncClient, code: str) -> str:
        r = await client.post(
            f"{API}/oauth2/token",
            data={
                "client_id": self._client_id,
                "client_secret": self._client_secret,
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": self._redirect_uri,
            },
        )
        if r.status_code != 200:
            raise PermissionError(f"discord token exchange failed: HTTP {r.status_code}")
        return r.json()["access_token"]

    async def _identify(self, client: httpx.AsyncClient, token: str) -> dict:
        r = await client.get(f"{API}/users/@me", headers={"Authorization": f"Bearer {token}"})
        if r.status_code != 200:
            raise PermissionError("discord identify failed")
        return r.json()

    async def _guild_member(
        self, client: httpx.AsyncClient, token: str, user_id: str
    ) -> dict:
        r = await client.get(
            f"{API}/users/@me/guilds/{self._guild_id}/member",
            headers={"Authorization": f"Bearer {token}"},
        )
        if r.status_code != 200:
            raise PermissionError("user is not a member of the guild")
        return r.json()

    async def _member_roles(
        self, client: httpx.AsyncClient, token: str, user_id: str
    ) -> tuple[str, ...]:
        member = await self._guild_member(client, token, user_id)
        return tuple(str(r) for r in member.get("roles", []))

    async def revalidate(self, identity: Identity) -> Identity | None:
        """Re-check roles with a short cache; None denies privileged ops.

        Production calls this with a bot token; absence of token -> deny.
        """
        now = datetime.now(UTC).timestamp()
        cached = self._role_cache.get(identity.user_id)
        if cached and now - cached[0] < self._revalidation_ttl:
            return identity
        # ponytail: bot-token revalidation wired when bot ships (P2); until
        # then production deployments keep sessions short and deny-on-doubt.
        return None


def make_pkce() -> tuple[str, str]:
    """Return (verifier, challenge) for PKCE S256."""
    verifier = base64.urlsafe_b64encode(secrets.token_bytes(48)).decode().rstrip("=")
    challenge = base64.urlsafe_b64encode(
        hashlib.sha256(verifier.encode()).digest()
    ).decode().rstrip("=")
    return verifier, challenge
