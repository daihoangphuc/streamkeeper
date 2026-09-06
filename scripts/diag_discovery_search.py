"""Diagnostic: run the real discovery search chain outside the API process.

Usage (from backend/ with venv active):
    python ../scripts/diag_discovery_search.py mycoffee.79
"""
from __future__ import annotations

import asyncio
import os
import sys

os.environ.setdefault("ENV", "development")
os.environ.setdefault("SECRET_KEY", "diag-secret-key-not-used-for-network")
os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///./diag.db")
os.environ.setdefault("STORAGE_BACKEND", "local")
os.environ.setdefault("REDIS_URL", "")

# Put backend/ on sys.path so `packages.*` imports resolve.
backend_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "backend")
sys.path.insert(0, backend_dir)

import logging  # noqa: E402

logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s %(message)s")

from packages.adapters.tiktok.client import TikTokClient  # noqa: E402
from packages.adapters.tiktok.search import (  # noqa: E402
    _SEARCH_PREVIEW_API,
    _SEARCH_USER_API,
    _SEARCH_USER_PAGE,
    TikTokProfileSearch,
    looks_like_username,
    normalize_query,
)
from packages.core.settings import get_settings  # noqa: E402


async def probe_sources(client: TikTokClient, handle: str) -> None:
    settings = get_settings()
    print("=== settings ===")
    print("worker_resolver_url:", repr(settings.tiktok_worker_resolver_url))
    print("cookie_session set:", bool((settings.tiktok_cookie_session or "").strip()))
    print("proxy pool:", client.proxy_pool.get_proxy())
    print()

    print("=== 1. search user JSON API ===")
    try:
        payload = await client.get_json(
            _SEARCH_USER_API,
            params={
                "aid": "1988",
                "app_language": "en",
                "device_platform": "web_pc",
                "from_page": "search",
                "keyword": handle,
                "cursor": "0",
                "count": "10",
            },
        )
        keys = list(payload.keys()) if isinstance(payload, dict) else type(payload).__name__
        print("OK, top-level keys:", keys)
        ul = (payload or {}).get("user_list") if isinstance(payload, dict) else None
        print("user_list entries:", len(ul) if isinstance(ul, list) else "MISSING/None")
    except Exception as exc:  # noqa: BLE001
        print("FAILED:", type(exc).__name__, str(exc)[:300])
    print()

    print("=== 2. search preview API (no cookie) ===")
    try:
        payload = await client.get_json(_SEARCH_PREVIEW_API, params={"keyword": handle}, with_cookie=False)
        sug = (payload or {}).get("sug_list") if isinstance(payload, dict) else None
        print("OK, sug_list entries:", len(sug) if isinstance(sug, list) else "MISSING/None")
        if isinstance(sug, list):
            for s in sug[:5]:
                print("  sug:", repr((s or {}).get("content")))
    except Exception as exc:  # noqa: BLE001
        print("FAILED:", type(exc).__name__, str(exc)[:300])
    print()

    print("=== 3. search user HTML page ===")
    try:
        html = await client.get_text(_SEARCH_USER_PAGE, params={"q": handle})
        has_universal = "__UNIVERSAL_DATA_FOR_REHYDRATION__" in html
        has_sigi = "SIGI_STATE" in html
        print(f"OK, html len={len(html)}, universal_data={has_universal}, sigi_state={has_sigi}")
    except Exception as exc:  # noqa: BLE001
        print("FAILED:", type(exc).__name__, str(exc)[:300])
    print()

    print("=== 4. profile HTML page ===")
    try:
        html = await client.get_text(f"https://www.tiktok.com/@{handle}")
        has_universal = "__UNIVERSAL_DATA_FOR_REHYDRATION__" in html
        print(f"OK, html len={len(html)}, universal_data={has_universal}, captcha={'captcha' in html.lower()}")
    except Exception as exc:  # noqa: BLE001
        print("FAILED:", type(exc).__name__, str(exc)[:300])
    print()


async def main() -> None:
    raw = sys.argv[1] if len(sys.argv) > 1 else "mycoffee.79"
    handle = normalize_query(raw)
    print(f"query={raw!r} -> handle={handle!r} looks_like_username={looks_like_username(handle)}")
    print()

    settings = get_settings()
    client = TikTokClient(settings)
    try:
        await probe_sources(client, handle)

        print("=== 5. full TikTokProfileSearch.search() ===")
        search = TikTokProfileSearch(client)
        results = await search.search(handle, limit=8)
        print(f"results: {len(results)}")
        for r in results:
            print(f"  @{r.username} live={r.is_live} followers={r.follower_count} name={r.display_name!r}")
    finally:
        await client.close()


if __name__ == "__main__":
    asyncio.run(main())
