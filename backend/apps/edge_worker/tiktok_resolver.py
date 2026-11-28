"""Direct TikTok & external Cloudflare Worker stream resolution for Edge Worker.

Security invariant: NEVER send the master `x-node-auth` credential to TikTok
APIs or third-party resolver URLs. Always instantiate a clean HTTP client with
no internal authentication headers when talking to external hosts.
"""
from __future__ import annotations

import json
import re
from typing import Any

import httpx

from apps.edge_worker.config import BROWSER_USER_AGENT, log
from packages.adapters.tiktok.parsers import (
    _extract_room_id,
    _parse_renditions,
    parse_api_live_user_payload,
)

_PUBLIC_HEADERS = {
    "User-Agent": BROWSER_USER_AGENT,
    "Referer": "https://www.tiktok.com/",
}


def extract_candidates_from_stream_url_data(stream_data: dict[str, Any]) -> list[dict[str, Any]]:
    """Parse TikTok `stream_url` payload while preserving rendition quality tiers."""
    if not isinstance(stream_data, dict):
        return []
    renditions = _parse_renditions({"data": {"stream_url": stream_data}})
    seen_urls: set[str] = set()
    candidates: list[dict[str, Any]] = []
    for r in renditions:
        if r.url and r.url not in seen_urls:
            seen_urls.add(r.url)
            candidates.append(
                {
                    "url": r.url,
                    "protocol": r.protocol,
                    "quality": r.quality,
                }
            )
    return candidates


def _search_nested_stream_url(obj: Any) -> dict[str, Any] | None:
    if isinstance(obj, dict):
        if "stream_url" in obj and isinstance(obj["stream_url"], dict):
            return obj["stream_url"]
        if "streamUrl" in obj and isinstance(obj["streamUrl"], dict):
            return obj["streamUrl"]
        for value in obj.values():
            found = _search_nested_stream_url(value)
            if found:
                return found
    elif isinstance(obj, list):
        for item in obj:
            found = _search_nested_stream_url(item)
            if found:
                return found
    return None


def _build_public_client() -> httpx.AsyncClient:
    """Return an HTTP client free of any master node credentials."""
    return httpx.AsyncClient(follow_redirects=True, timeout=12.0)


async def _fetch_webcast_candidates(
    client: httpx.AsyncClient, room_id: str
) -> list[dict[str, Any]]:
    res = await client.get(
        f"https://webcast.tiktok.com/webcast/room/info/?aid=1988&room_id={room_id}",
        headers=_PUBLIC_HEADERS,
        timeout=10.0,
    )
    if res.status_code != 200:
        return []
    stream_data = (res.json().get("data") or {}).get("stream_url") or {}
    return extract_candidates_from_stream_url_data(stream_data)


async def resolve_tiktok_direct(
    username: str,
    room_id: str | None,
    *,
    http_client: httpx.AsyncClient | None = None,
) -> tuple[list[dict[str, Any]], str | None]:
    """Resolve TikTok live stream URLs directly using the edge node's clean IP."""
    owns_client = http_client is None
    client = http_client if http_client is not None else _build_public_client()
    resolved_room_id = room_id
    try:
        # Step 1: webcast/room/info when room_id is known
        if resolved_room_id:
            try:
                cands = await _fetch_webcast_candidates(client, resolved_room_id)
                if cands:
                    return cands, resolved_room_id
            except Exception as err:  # noqa: BLE001
                log.debug("direct_webcast_info_error", error=str(err))

        clean_user = username.lstrip("@").strip()
        if not clean_user:
            return [], resolved_room_id

        # Step 2: api-live/user/room by uniqueId
        try:
            res = await client.get(
                f"https://www.tiktok.com/api-live/user/room/?aid=1988&sourceType=54&uniqueId={clean_user}",
                headers=_PUBLIC_HEADERS,
                timeout=10.0,
            )
            if res.status_code == 200:
                payload = res.json()
                parsed_room_id, *_ = parse_api_live_user_payload(payload, clean_user)
                if parsed_room_id:
                    resolved_room_id = parsed_room_id
                    cands = await _fetch_webcast_candidates(client, resolved_room_id)
                    if cands:
                        return cands, resolved_room_id
                live_room = (payload.get("data") or {}).get("liveRoom") or {}
                if isinstance(live_room.get("streamUrl"), dict):
                    cands = extract_candidates_from_stream_url_data(live_room["streamUrl"])
                    if cands:
                        return cands, resolved_room_id
        except Exception as err:  # noqa: BLE001
            log.debug("direct_api_live_user_room_error", error=str(err))

        # Step 3: Scrape public live/profile HTML for embedded streamData or room_id
        for url in (
            f"https://www.tiktok.com/@{clean_user}/live",
            f"https://www.tiktok.com/@{clean_user}",
        ):
            try:
                res = await client.get(url, headers=_PUBLIC_HEADERS, timeout=12.0)
                if res.status_code != 200:
                    continue
                html = res.text
                for script_match in re.finditer(r"<script[^>]*>(.*?)</script>", html, re.DOTALL):
                    s_text = script_match.group(1).strip()
                    if "streamData" not in s_text and "liveRoom" not in s_text:
                        continue
                    try:
                        blob = json.loads(s_text)
                    except ValueError:
                        continue
                    s_found = _search_nested_stream_url(blob)
                    if s_found:
                        cands = extract_candidates_from_stream_url_data(s_found)
                        if cands:
                            return cands, resolved_room_id

                extracted_id = _extract_room_id(html)
                if extracted_id:
                    resolved_room_id = extracted_id
                    cands = await _fetch_webcast_candidates(client, resolved_room_id)
                    if cands:
                        return cands, resolved_room_id
                    break
            except Exception as err:  # noqa: BLE001
                log.debug("direct_scrape_live_html_error", url=url, error=str(err))

        return [], resolved_room_id
    finally:
        if owns_client:
            await client.aclose()


async def resolve_via_worker_url(
    resolver_url: str,
    username: str,
    *,
    http_client: httpx.AsyncClient | None = None,
) -> dict[str, Any] | None:
    """Query optional external Cloudflare Worker resolver without leaking `x-node-auth`."""
    if not resolver_url:
        return None
    target_url = f"{resolver_url.rstrip('/')}/?username={username}"
    owns_client = http_client is None
    client = http_client if http_client is not None else _build_public_client()
    try:
        res = await client.get(target_url, timeout=15.0)
        if res.status_code == 200:
            worker_stream_url = res.json().get("stream_url")
            if worker_stream_url:
                return {
                    "url": worker_stream_url,
                    "protocol": "hls" if ".m3u8" in worker_stream_url else "flv",
                }
    except Exception as exc:  # noqa: BLE001
        log.warning("resolve_stream_url_error", error=str(exc))
    finally:
        if owns_client:
            await client.aclose()
    return None
