"""Benchmark: time every outbound source the discovery search touches.

Run from backend/ venv:  python ../scripts/bench_discovery_sources.py [handle]

Each source is called exactly once (no tenacity retries) and timed separately,
so we can see which stage of the typeahead pipeline is slow and which ones are
blocked (403/empty) for the current IP.
"""
from __future__ import annotations

import asyncio
import sys
import time

sys.path.insert(0, "backend")

from packages.adapters.tiktok.client import TikTokClient  # noqa: E402

HANDLE = sys.argv[1] if len(sys.argv) > 1 else "charlidamelio"

SOURCES = {
    "search_user_api": (
        "https://www.tiktok.com/api/search/user/full/",
        {"aid": "1988", "app_language": "en", "device_platform": "web_pc", "from_page": "search",
         "keyword": HANDLE, "cursor": "0", "count": "10"},
        "json",
    ),
    "search_preview_api": (
        "https://www.tiktok.com/api/search/general/preview/",
        {"keyword": HANDLE},
        "json",
    ),
    "profile_page": (f"https://www.tiktok.com/@{HANDLE}", None, "text"),
    "search_user_page": ("https://www.tiktok.com/search/user", {"q": HANDLE}, "text"),
    "api_live_room": (
        "https://www.tiktok.com/api-live/user/room/",
        {"aid": "1988", "sourceType": "54", "uniqueId": HANDLE},
        "json",
    ),
}


async def main() -> None:
    client = TikTokClient()
    print(f"handle={HANDLE!r}  proxy={'yes' if client.settings.tiktok_proxy_pool_url else 'no'}  "
          f"cookie={'yes' if client.settings.tiktok_cookie_session else 'no'}  "
          f"worker={'yes' if client.settings.tiktok_worker_resolver_url else 'no'}")
    for name, (url, params, kind) in SOURCES.items():
        t0 = time.perf_counter()
        try:
            if kind == "json":
                data = await client.get_json(url, params=params)
                size = len(str(data))
                summary = f"keys={list(data)[:6]}"
            else:
                text = await client.get_text(url, params=params)
                size = len(text)
                summary = f"has_universal={'__UNIVERSAL_DATA_FOR_REHYDRATION__' in text}"
            dt = (time.perf_counter() - t0) * 1000
            print(f"{name:20s} {dt:8.0f} ms  {size:8d} B  {summary}")
        except Exception as exc:
            dt = (time.perf_counter() - t0) * 1000
            print(f"{name:20s} {dt:8.0f} ms  FAILED: {type(exc).__name__}: {str(exc)[:120]}")
    await client.close()


if __name__ == "__main__":
    asyncio.run(main())
