"""Notification provider port (Discord bot is P2; port ready)."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Mapping


class NotificationProvider(ABC):
    """Send notifications to owners/admins. Bot implementation deferred (P2)."""

    @abstractmethod
    async def notify_job_event(
        self, recipient_discord_id: str, event: str, context: Mapping[str, object]
    ) -> None: ...
