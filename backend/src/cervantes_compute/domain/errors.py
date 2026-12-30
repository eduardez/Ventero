"""Domain-level error types (no framework imports)."""


class ConfigurationError(Exception):
    """Bootstrap or operational configuration is invalid for the current mode."""
