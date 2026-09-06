"""Simulate the worst case for typeahead: a datacenter IP that TikTok 403s on
every source (the common VPS situation), with a realistic per-attempt RTT of
300ms and tenacity-style backoff on the retrying client.

Measures the old-style cost (retrying client, what the pipeline did before) vs
the new one (single-shot + per-source breaker) for three consecutive searches.
"""
from __future__ import annotations

import asyncio
import sys
import time

sys.path.insert(0, "backend")

from packages.adapters.tiktok.client import RateLimited  # noqa: E402
from packages.adapters.tiktok.search import TikTokProfileSearch  # noqa: E402

RTT = 0.3  # seconds per HTTP attempt to tiktok.com from a far-away VPS


def old_retry_budget() -> float:
    """What one blocked source cost before: attempt, wait 1s, attempt, wait 2s
    -> cancelled by the 2.5s wait_for cap. Plus the HTML page fallback stage."""
    return 2.5  # per source, and sources ran in parallel, so stage1 = 2.5s


async def blocked_send(url, params=None, with_cookie=True, *, as_json=True):
    await asyncio.sleep(RTT)
    raise RateLimited("status=403")


async def main() -> None:
    from packages.adapters.tiktok.client import TikTokClient

    client = TikTokClient.__new__(TikTokClient)
    client.settings = type("S", (), {"tiktok_worker_resolver_url": "", "tiktok_cookie_session": ""})()
    client.proxy_pool = None
    client.captcha_solver = None
    client._clients = {}
    client.get_json_once = blocked_send
    client.get_text_once = blocked_send

    search = TikTokProfileSearch(client)
    total_new = 0.0
    for i in range(1, 6):
        t0 = time.perf_counter()
        results = await search.search("charli", limit=5)
        dt = time.perf_counter() - t0
        total_new += dt
        print(f"new-code blocked search #{i}: {dt*1000:7.0f} ms  results={len(results)}")

    old_total = 5 * (old_retry_budget() * 2) + 5 * 2.0  # stage1 + page fallback + confirm_live cap
    print(f"old-code blocked searches x3 (analytical): {old_total*1000:7.0f} ms")
    print(f"new-code blocked searches x3 (measured):   {total_new*1000:7.0f} ms")


if __name__ == "__main__":
    asyncio.run(main())
