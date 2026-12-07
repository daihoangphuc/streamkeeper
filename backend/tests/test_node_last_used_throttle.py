"""Regression: node auth must not write last_used_at on every request."""
from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest

from apps.api.routers import nodes as nodes_module


class _Result:
    def __init__(self, row):
        self._row = row

    def scalar_one_or_none(self):
        return self._row


class _FakeDb:
    def __init__(self, token_row, node):
        self.token_row = token_row
        self.node = node
        self.commits = 0
        self.closed = 0

    async def execute(self, _stmt):
        return _Result(self.token_row)

    async def get(self, _model, _key):
        return self.node

    async def commit(self):
        self.commits += 1

    async def close(self):
        self.closed += 1


def _token(last_used=None) -> SimpleNamespace:
    return SimpleNamespace(
        last_used_at=last_used,
        scopes=["heartbeat"],
        node_id=uuid.uuid4(),
        revoked_at=None,
        expires_at=datetime.now(UTC) + timedelta(days=1),
    )


def _request(path="/api/v1/nodes/heartbeat") -> SimpleNamespace:
    return SimpleNamespace(url=SimpleNamespace(path=path))


@pytest.mark.asyncio
async def test_first_request_writes_last_used(monkeypatch):
    monkeypatch.setattr(nodes_module, "get_settings", lambda: SimpleNamespace(
        node_token_last_used_flush_seconds=60.0
    ))
    token = _token()
    db = _FakeDb(token, SimpleNamespace(id=token.node_id, node_name="n1"))
    monkeypatch.setattr(nodes_module, "SessionFactory", lambda: db)
    await nodes_module.require_node_auth(_request(), "token")
    assert db.commits == 1
    assert db.closed == 1
    assert token.last_used_at is not None


@pytest.mark.asyncio
async def test_second_request_within_window_does_not_write(monkeypatch):
    monkeypatch.setattr(nodes_module, "get_settings", lambda: SimpleNamespace(
        node_token_last_used_flush_seconds=60.0
    ))
    token = _token()
    db = _FakeDb(token, SimpleNamespace(id=token.node_id, node_name="n1"))
    monkeypatch.setattr(nodes_module, "SessionFactory", lambda: db)
    await nodes_module.require_node_auth(_request(), "token")
    first = token.last_used_at
    await nodes_module.require_node_auth(_request(), "token")
    assert db.commits == 1
    assert db.closed == 2
    assert token.last_used_at == first


@pytest.mark.asyncio
async def test_stale_last_used_writes_again(monkeypatch):
    monkeypatch.setattr(nodes_module, "get_settings", lambda: SimpleNamespace(
        node_token_last_used_flush_seconds=60.0
    ))
    token = _token(datetime.now(UTC) - timedelta(seconds=61))
    db = _FakeDb(token, SimpleNamespace(id=token.node_id, node_name="n1"))
    monkeypatch.setattr(nodes_module, "SessionFactory", lambda: db)
    await nodes_module.require_node_auth(_request(), "token")
    assert db.commits == 1
    assert db.closed == 1


@pytest.mark.asyncio
async def test_naive_last_used_is_treated_as_utc(monkeypatch):
    monkeypatch.setattr(nodes_module, "get_settings", lambda: SimpleNamespace(
        node_token_last_used_flush_seconds=60.0
    ))
    naive = datetime.now() - timedelta(seconds=5)
    token = _token(naive)
    db = _FakeDb(token, SimpleNamespace(id=token.node_id, node_name="n1"))
    monkeypatch.setattr(nodes_module, "SessionFactory", lambda: db)
    await nodes_module.require_node_auth(_request(), "token")
    assert db.commits == 0
    assert db.closed == 1


@pytest.mark.asyncio
async def test_zero_flush_restores_write_every_request(monkeypatch):
    monkeypatch.setattr(nodes_module, "get_settings", lambda: SimpleNamespace(
        node_token_last_used_flush_seconds=0.0
    ))
    token = _token(datetime.now(UTC))
    db = _FakeDb(token, SimpleNamespace(id=token.node_id, node_name="n1"))
    monkeypatch.setattr(nodes_module, "SessionFactory", lambda: db)
    await nodes_module.require_node_auth(_request(), "token")
    assert db.commits == 1
    assert db.closed == 1
