"""Configuration: bootstrap-from-environment, operational config from DB.

Bootstrap invariants (checked at startup, fail-closed):
- APP_ENV=production with SIMULATION_MODE=true aborts.
- production requires every bootstrap secret to be set.
- DevIdentityProvider only available when SIMULATION_MODE.
"""

from __future__ import annotations

from enum import StrEnum
from functools import lru_cache

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

from cervantes_compute.domain.errors import ConfigurationError


class AppEnv(StrEnum):
    DEVELOPMENT = "development"
    PRODUCTION = "production"


class Settings(BaseSettings):
    """Bootstrap settings. Operational config lives in PostgreSQL."""

    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    app_env: AppEnv = AppEnv.DEVELOPMENT
    simulation_mode: bool = True
    database_url: str = "postgresql+asyncpg://cervantes:cervantes@localhost:5432/cervantes"
    secret_key: str = "dev-insecure-secret-key-change-me"
    cors_origins: str = "http://localhost:5173"

    discord_client_id: str = ""
    discord_client_secret: str = ""
    discord_guild_id: str = ""
    discord_oauth_redirect_uri: str = "http://localhost:8000/api/v1/auth/callback"

    clearml_api_host: str = "http://localhost:30036"
    clearml_api_access_key: str = ""
    clearml_api_secret_key: str = ""

    github_app_id: str = ""
    github_app_private_key_path: str = ""
    github_app_installation_id: str = ""

    session_ttl_seconds: int = 60 * 60 * 24
    discord_revalidation_ttl_seconds: int = 60
    scheduler_heartbeat_seconds: int = 30
    reservation_ttl_seconds: int = 120

    @property
    def is_production(self) -> bool:
        return self.app_env is AppEnv.PRODUCTION

    def validate_bootstrap(self) -> None:
        """Raise ConfigurationError if the environment is inconsistent."""
        if self.is_production and self.simulation_mode:
            raise ConfigurationError(
                "SIMULATION_MODE=true is not allowed when APP_ENV=production"
            )
        if self.is_production:
            if self.secret_key in ("", "dev-insecure-secret-key-change-me"):
                raise ConfigurationError("SECRET_KEY must be set to a real value")
            missing = sorted(
                name
                for name in (
                    "discord_client_id",
                    "discord_client_secret",
                    "discord_guild_id",
                    "clearml_api_access_key",
                    "clearml_api_secret_key",
                )
                if not getattr(self, name)
            )
            if missing:
                raise ConfigurationError(f"production bootstrap secrets missing: {missing}")


@lru_cache
def get_settings() -> Settings:
    settings = Settings()  # type: ignore[call-arg]
    settings.validate_bootstrap()
    return settings
