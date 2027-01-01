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


def resolve_public_ips(
    hostname: str,
    *,
    getaddrinfo_fn: Callable[..., Any] = socket.getaddrinfo,
) -> list[str]:
    """Resolve `hostname` once and return verified public IP strings, rejecting any internal/private IP."""
    clean = (hostname or "").strip()
    if is_internal_hostname(clean):
        return []
    literal_ip = parse_ip_literal(clean)
    if literal_ip is not None:
        return [] if is_disallowed_ip(literal_ip) else [str(literal_ip)]
    try:
        infos = getaddrinfo_fn(clean, None)
    except Exception:  # noqa: BLE001
        return []
    if not infos:
        return []
    ips: list[str] = []
    seen: set[str] = set()
    for info in infos:
        ip = parse_ip_literal(info[4][0])
        if ip is None or is_disallowed_ip(ip):
            return []
        ip_str = str(ip)
        if ip_str not in seen:
            seen.add(ip_str)
            ips.append(ip_str)
    return ips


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
    return bool(resolve_public_ips(parsed.hostname, getaddrinfo_fn=getaddrinfo_fn))


# TikTok live-stream CDN host suffixes observed in code/tests/fixtures.
# Operators can extend via TIKTOK_STREAM_HOST_SUFFIXES (comma-separated).
TIKTOK_STREAM_HOST_SUFFIXES = (
    ".tiktok.com",
    ".tiktokcdn.com",
    ".tiktokcdn-us.com",
    ".tiktokcdn-eu.com",
    ".tiktokv.com",
    ".muscdn.com",
    ".ibytedtos.com",
    ".byteimg.com",
    ".byteoversea.com",
)


def _normalize_host_suffixes(extra: str | None) -> tuple[str, ...]:
    suffixes = list(TIKTOK_STREAM_HOST_SUFFIXES)
    for raw in (extra or "").split(","):
        item = raw.strip().lower().rstrip(".")
        if not item:
            continue
        if not item.startswith("."):
            item = "." + item
        if item not in suffixes:
            suffixes.append(item)
    return tuple(suffixes)


def is_tiktok_stream_host(hostname: str | None, extra_suffixes: str | None = None) -> bool:
    host = (hostname or "").strip().lower().rstrip(".")
    if not host or is_internal_hostname(host):
        return False
    return any(host.endswith(suffix) for suffix in _normalize_host_suffixes(extra_suffixes))


def is_allowed_tiktok_stream_url(
    url: str,
    *,
    extra_suffixes: str | None = None,
    resolve: bool = False,
    getaddrinfo_fn: Callable[..., Any] = socket.getaddrinfo,
) -> bool:
    """HTTPS + TikTok CDN host allowlist (+ public-IP check when resolve)."""
    try:
        parsed = urlparse(url)
        _ = parsed.port
    except Exception:  # noqa: BLE001
        return False
    if parsed.scheme != "https" or not parsed.hostname:
        return False
    if parsed.username or parsed.password:
        return False
    if not is_tiktok_stream_host(parsed.hostname, extra_suffixes):
        return False
    if resolve:
        return bool(resolve_public_ips(parsed.hostname, getaddrinfo_fn=getaddrinfo_fn))
    return True

def create_ssrf_safe_transport(
    *,
    proxy: str | None = None,
    getaddrinfo_fn: Callable[..., Any] = socket.getaddrinfo,
):
    """Build an httpx.AsyncHTTPTransport that validates & pins public IPs at TCP connect time (blocks DNS rebinding)."""
    import asyncio

    import httpcore
    import httpx

    transport = httpx.AsyncHTTPTransport(proxy=proxy)
    inner_backend = getattr(transport._pool, "_network_backend", None)

    class _SSRFPinnedBackend(httpcore.AsyncNetworkBackend):
        def __init__(self, inner) -> None:
            self._inner = inner

        async def connect_tcp(
            self,
            host: str,
            port: int,
            timeout: float | None = None,
            local_address: str | None = None,
            socket_options=None,
        ):
            verified_ips = await asyncio.to_thread(
                resolve_public_ips, host, getaddrinfo_fn=getaddrinfo_fn
            )
            if not verified_ips:
                raise httpcore.ConnectError(f"SSRF protection blocked unsafe host: {host}")
            return await self._inner.connect_tcp(
                verified_ips[0],
                port,
                timeout=timeout,
                local_address=local_address,
                socket_options=socket_options,
            )

        async def connect_unix_socket(self, path: str, timeout: float | None = None, socket_options=None):
            raise httpcore.ConnectError("Unix domain socket connections are disallowed")

        async def sleep(self, seconds: float) -> None:
            await self._inner.sleep(seconds)

    if inner_backend is not None:
        transport._pool._network_backend = _SSRFPinnedBackend(inner_backend)
    return transport


def is_trusted_proxy_peer(
    peer_ip: str | None, *, trust_all: bool = False, cidrs: str | None = None
) -> bool:
    """Return True when the immediate TCP peer is a trusted reverse proxy.

    When ``cidrs`` (comma-separated, from TRUSTED_PROXY_CIDRS) is configured
    it is authoritative: only peers inside those networks may assert proxy
    headers. Empty keeps the legacy loopback/private-peer behaviour so
    existing gateway/tunnel deploys keep working until tightened.
    """
    if trust_all:
        return True
    if not peer_ip:
        return False
    cleaned = peer_ip.strip().lower()
    if not cleaned:
        return False
    networks = []
    for part in (cidrs or "").split(","):
        part = part.strip()
        if not part:
            continue
        try:
            networks.append(ipaddress.ip_network(part, strict=False))
        except ValueError:
            continue
    if networks:
        try:
            ip = ipaddress.ip_address(cleaned)
        except ValueError:
            return False
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        return any(ip.version == net.version and ip in net for net in networks)
    if cleaned in ("testclient", "localhost", "::1", "caddy", "gateway"):
        return True
    try:
        ip = ipaddress.ip_address(cleaned)
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return ip.is_loopback or ip.is_private
