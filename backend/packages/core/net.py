"""Network & SSRF helpers shared across API routers, middleware, and workers."""
from __future__ import annotations

import ipaddress
import socket
from collections.abc import Callable
from typing import Any
from urllib.parse import urlparse


def _is_disallowed_ip(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_reserved
        or ip.is_multicast
        or ip.is_unspecified
    )


def is_safe_url(
    url: str,
    *,
    getaddrinfo_fn: Callable[..., Any] = socket.getaddrinfo,
) -> bool:
    """Block SSRF: refuse non-HTTP(S) schemes and private/loopback/link-local hosts."""
    try:
        parsed = urlparse(url)
    except Exception:  # noqa: BLE001
        return False
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return False
    try:
        infos = getaddrinfo_fn(parsed.hostname, None)
    except Exception:  # noqa: BLE001
        return False
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if _is_disallowed_ip(ip):
            return False
    return True


def is_trusted_proxy_peer(peer_ip: str | None, *, trust_all: bool = False) -> bool:
    """Return True when the immediate TCP peer is a trusted reverse proxy."""
    if trust_all:
        return True
    if not peer_ip:
        return False
    cleaned = peer_ip.strip().lower()
    if not cleaned:
        return False
    if cleaned in ("testclient", "localhost", "::1", "caddy", "gateway"):
        return True
    try:
        ip = ipaddress.ip_address(cleaned)
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return ip.is_loopback or ip.is_private
