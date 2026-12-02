"""Network & SSRF helpers shared across API routers, middleware, and workers."""
from __future__ import annotations

import ipaddress
import socket
from collections.abc import Callable
from typing import Any
from urllib.parse import urlparse

_CGNAT_NET = ipaddress.ip_network("100.64.0.0/10")
_NAT64_NET = ipaddress.ip_network("64:ff9b::/96")
_NAT64_LOCAL_NET = ipaddress.ip_network("64:ff9b:1::/48")
_INTERNAL_HOSTNAMES = frozenset(
    {
        "localhost",
        "localhost.localdomain",
        "api",
        "worker",
        "caddy",
        "gateway",
        "garage",
        "telegram-bot-api",
        "sqlite-bootstrap",
        "host.docker.internal",
        "metadata.google.internal",
    }
)


def parse_ip_literal(host: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    """Parse canonical IPv4/IPv6 as well as legacy decimal/octal/hex/shorthand IPv4 literals."""
    cleaned = (host or "").strip()
    if not cleaned:
        return None
    if cleaned.startswith("[") and cleaned.endswith("]"):
        cleaned = cleaned[1:-1]
    if "%" in cleaned:
        cleaned = cleaned.split("%", 1)[0]
    try:
        return ipaddress.ip_address(cleaned)
    except ValueError:
        pass
    # Catch non-canonical IPv4 forms accepted by OS resolvers (2130706433, 0x7f000001, 127.1, 0177.0.0.1).
    try:
        return ipaddress.IPv4Address(socket.inet_aton(cleaned))
    except OSError:
        return None


def is_internal_hostname(hostname: str) -> bool:
    """Return True for localhost, Docker Compose service names, or `.internal`/`.local` suffixes."""
    host = (hostname or "").strip().rstrip(".").lower()
    if not host:
        return True
    if host in _INTERNAL_HOSTNAMES:
        return True
    return host.endswith((".internal", ".local", ".localhost"))


def is_disallowed_ip(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None:
            return is_disallowed_ip(ip.ipv4_mapped)
        if ip.sixtofour is not None and is_disallowed_ip(ip.sixtofour):
            return True
        if ip.teredo is not None:
            server, client = ip.teredo
            if is_disallowed_ip(server) or is_disallowed_ip(client):
                return True
        if ip in _NAT64_NET or ip in _NAT64_LOCAL_NET:
            return True
    if isinstance(ip, ipaddress.IPv4Address) and ip in _CGNAT_NET:
        return True
    return (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_reserved
        or ip.is_multicast
        or ip.is_unspecified
    )


_is_disallowed_ip = is_disallowed_ip


def is_safe_url(
    url: str,
    *,
    getaddrinfo_fn: Callable[..., Any] = socket.getaddrinfo,
) -> bool:
    """Block SSRF: refuse non-HTTP(S) schemes and private/loopback/link-local/CGNAT hosts."""
    try:
        parsed = urlparse(url)
        _ = parsed.port
    except Exception:  # noqa: BLE001
        return False
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return False
    if parsed.username or parsed.password:
        return False
    if is_internal_hostname(parsed.hostname):
        return False
    literal_ip = parse_ip_literal(parsed.hostname)
    if literal_ip is not None and is_disallowed_ip(literal_ip):
        return False
    try:
        infos = getaddrinfo_fn(parsed.hostname, None)
    except Exception:  # noqa: BLE001
        return False
    if not infos:
        return False
    for info in infos:
        ip = parse_ip_literal(info[4][0])
        if ip is None or is_disallowed_ip(ip):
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
