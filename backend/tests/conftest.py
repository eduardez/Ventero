"""Shared fixtures: app with sqlite, client, admin/researcher/outsider sessions."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from cervantes_compute.app import create_app
from cervantes_compute.config import Settings


@pytest.fixture
def app():
    return create_app(Settings(database_url="sqlite+aiosqlite:///:memory:"))


@pytest.fixture
def client(app):
    with TestClient(app) as c:
        yield c


def _login(client: TestClient, role: str) -> None:
    r = client.get("/api/v1/auth/dev-login", params={"role": role})
    assert r.status_code == 200, r.text


@pytest.fixture
def admin(client):
    _login(client, "admin")
    return client


@pytest.fixture
def reviewer(client):
    _login(client, "reviewer")
    return client


@pytest.fixture
def researcher(client):
    _login(client, "researcher")
    return client


@pytest.fixture
def outsider(client):
    _login(client, "outsider")
    return client
