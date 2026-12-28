"""Regression: salvage cooldown must never skip the FIRST attempt just because
time.monotonic() is small on a freshly-booted CI runner (sentinel must be None)."""
import asyncio
import uuid
from datetime import UTC, datetime

import apps.api.routers.nodes as nodes_mod


def test_salvage_cooldown_first_attempt_not_skipped_on_small_monotonic(monkeypatch):
    monkeypatch.setattr(nodes_mod.time, "monotonic", lambda: 5.0)  # fresh-boot clock < cooldown
    calls = []

    async def _fake_salvage(sid, reason=None, spawn_continuation=True):
        calls.append(sid)
        return True

    monkeypatch.setattr(
        "apps.postprocess_worker.edge_salvage.salvage_edge_session", _fake_salvage
    )
    nodes_mod._SALVAGE_LAST_ATTEMPT.clear()
    sid = uuid.uuid4()
    now = datetime.now(UTC)

    # First attempt MUST proceed even though monotonic (5s) < cooldown (120s).
    asyncio.run(nodes_mod._reconcile_dropped_edge_sessions("n1", [(sid, False)], now))
    assert calls == [sid], "first salvage attempt was wrongly skipped by cooldown"

    # Within cooldown -> skipped (no duplicate hammering every heartbeat).
    asyncio.run(nodes_mod._reconcile_dropped_edge_sessions("n1", [(sid, False)], now))
    assert calls == [sid]

    # After cooldown -> proceeds again.
    monkeypatch.setattr(
        nodes_mod.time, "monotonic",
        lambda: 5.0 + nodes_mod._SALVAGE_COOLDOWN_SECONDS + 1.0,
    )
    asyncio.run(nodes_mod._reconcile_dropped_edge_sessions("n1", [(sid, False)], now))
    assert calls == [sid, sid]
