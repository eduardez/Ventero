"""initial schema: all MVP tables

Revision ID: 0001
Revises:
Create Date: 2026-12-31
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0001"
down_revision = None
branch_labels = None
depends_on = None

TABLES = [
    "principals",
    "discord_role_snapshots",
    "workers",
    "worker_capabilities",
    "jobs",
    "job_attempts",
    "job_events",
    "reviews",
    "artifact_references",
    "resource_reservations",
    "usage_accounting",
    "quota_policies",
    "audit_events",
    "idempotency_keys",
    "config_revisions",
    "sessions",
]


def upgrade() -> None:
    from cervantes_compute.db import models  # noqa: F401 — metadata source

    from cervantes_compute.db.models import Base

    Base.metadata.create_all(bind=op.get_bind())


def downgrade() -> None:
    from cervantes_compute.db.models import Base

    Base.metadata.drop_all(bind=op.get_bind())
