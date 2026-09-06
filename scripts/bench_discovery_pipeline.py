"""End-to-end timing of the discovery search pipeline (search + confirm_live),
exactly the work the /api/v1/discovery/search route does per fresh query.

Run:  SECRET_KEY=... ENV=development python ../scripts/bench_discovery_pipeline.py [handle]
"""
from __future__ import annotations

import asyncio
import sys
import time

sys.path.insert(0, "backend")

from packages.adapters.base import ResolvedTarget  # noqa: E402
from packages.adapters.tiktok.adapter import TikTokAdapter  # noqa: E402
from packages.core.settings import get_settings  # noqa: E402


async def main() -> None:
    handle = sys.argv[1] if len(sys.argv) > 1 else "charlidamelio"
    settings = get_settings()
    adapter = TikTokAdapter()

    for label, fn in (
        ("search_profiles (route budget %.0fs)" % settings.discovery_request_timeout,
         lambda: adapter.search_profiles(handle, limit=5)),
    ):
        t0 = time.perf_counter()
        results = await fn()
        dt = (time.perf_counter() - t0) * 1000
        print(f"{label:40s} {dt:8.0f} ms  -> {len(results)} results "
              f"{[r.username for r in results]}")

    # _confirm_live stage: what the route does for up to 5 results
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "discovery_router", "apps/api/routers/discovery.py"
    )
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    _confirm_live = mod._confirm_live

    from apps.api.schemas import ProfileSuggestionOut  # noqa: E402
    items = [ProfileSuggestionOut.from_model(r) for r in results][: settings.discovery_live_check_limit]
    t0 = time.perf_counter()
    await _confirm_live(adapter, items, settings.discovery_live_check_limit)
    dt = (time.perf_counter() - t0) * 1000
    print(f"{'_confirm_live (cap 2s/user, parallel)':40s} {dt:8.0f} ms  "
          f"live={[i.username for i in items if i.is_live]}")

    # per-user cost of the cheap live path (one user, no room_id hint)
    t0 = time.perf_counter()
    status = await asyncio.wait_for(
        adapter.check_live(
            ResolvedTarget(platform_code="tiktok", external_username=handle)
        ),
        timeout=10.0,
    )
    dt = (time.perf_counter() - t0) * 1000
    print(f"{'check_live(offline user, full chain)':40s} {dt:8.0f} ms  is_live={status.is_live}")
    await adapter.close()


if __name__ == "__main__":
    asyncio.run(main())
