"""HTTP client for TikTok's public webcast endpoints.

Defensive by design (spec section 6): realistic headers + cookie jar, optional
rotating proxy pool (config-driven, never hardcoded), exponential backoff with
jitter on 403/429. This is the single place that talks to TikTok over the wire;
keep it replaceable.
"""
from __future__ import annotations

import random

import httpx
from tenacity import (
    retry,
    retry_if_exception_type,
    stop_after_attempt,
    wait_exponential_jitter,
)

from packages.core.logging import get_logger
from packages.core.settings import Settings, get_settings

log = get_logger("tiktok.client")


class RateLimited(Exception):
    """403/429 from TikTok's CDN/WAF layer -- backoff and (maybe) rotate proxy."""


_DEFAULT_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    "Referer": "https://www.tiktok.com/",
}


class TikTokClient:
    def __init__(self, settings: Settings | None = None) -> None:
        self.settings = settings or get_settings()
        self._proxies = [
            p.strip()
            for p in (self.settings.tiktok_proxy_pool_url or "").split(",")
            if p.strip()
        ]

    def _proxy(self) -> str | None:
        return random.choice(self._proxies) if self._proxies else None

    def _headers(self) -> dict[str, str]:
        headers = dict(_DEFAULT_HEADERS)
        if self.settings.tiktok_cookie_session:
            headers["Cookie"] = f"sessionid={self.settings.tiktok_cookie_session}"
        return headers

    def stream_headers(self) -> dict[str, str]:
        """Headers that ffmpeg/ffprobe must send to open the signed CDN stream
        URLs. Without a browser User-Agent + Referer the TikTok CDN stalls the
        connection (which shows up as an ffprobe timeout / verify.failed)."""
        headers = {
            "User-Agent": _DEFAULT_HEADERS["User-Agent"],
            "Referer": "https://www.tiktok.com/",
        }
        if self.settings.tiktok_cookie_session:
            headers["Cookie"] = f"sessionid={self.settings.tiktok_cookie_session}"
        return headers

    @retry(
        retry=retry_if_exception_type(RateLimited),
        wait=wait_exponential_jitter(initial=1, max=30),
        stop=stop_after_attempt(4),
        reraise=True,
    )
    async def get_json(self, url: str, params: dict | None = None) -> dict:
        proxy = self._proxy()
        async with httpx.AsyncClient(
            headers=self._headers(), timeout=15.0, proxy=proxy, follow_redirects=True
        ) as client:
            resp = await client.get(url, params=params)
            if resp.status_code in (403, 429):
                log.warning("tiktok.blocked", status=resp.status_code, proxied=bool(proxy))
                raise RateLimited(f"status={resp.status_code}")
            resp.raise_for_status()
            return resp.json()

    @retry(
        retry=retry_if_exception_type(RateLimited),
        wait=wait_exponential_jitter(initial=1, max=30),
        stop=stop_after_attempt(4),
        reraise=True,
    )
    async def get_text(self, url: str, params: dict | None = None) -> str:
        """Fetch a page as text (used to scrape the room id out of the live page
        HTML when the JSON room endpoint is unavailable)."""
        proxy = self._proxy()
        async with httpx.AsyncClient(
            headers=self._headers(), timeout=15.0, proxy=proxy, follow_redirects=True
        ) as client:
            resp = await client.get(url, params=params)
            if resp.status_code in (403, 429):
                log.warning("tiktok.blocked", status=resp.status_code, proxied=bool(proxy))
                raise RateLimited(f"status={resp.status_code}")
            resp.raise_for_status()
            return resp.text
