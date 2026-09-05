"""Storage backend factory.

``get_storage()`` returns the configured backend: local filesystem (default, no
external deps), S3-compatible object storage (Garage / R2 / B2), or Telegram
(private channel as the cold archive tier). All expose the same async contract:
``ensure_bucket``, ``upload_file``, ``presign_download`` (``download=`` toggles
attachment disposition), and ``delete``.

Every backend instance is cached per Settings object (weakref-verified, so a
garbage-collected Settings never resurrects a stale instance):
- TelegramStorage owns a pooled httpx client and the adaptive rate limiter --
  rebuilding it per request would leak sockets and reset the 429 pacing.
- ObjectStorage builds a boto3 client per construction (signature config,
  endpoint resolution) -- building one per row in list endpoints is pure waste.
- LocalStorage is cheap but stateless, so caching it is harmless and keeps the
  contract uniform.
"""
from __future__ import annotations

import weakref
from typing import TYPE_CHECKING

from packages.core.settings import Settings, get_settings

if TYPE_CHECKING:
    from packages.storage.base import Storage

_STORAGE_INSTANCES: dict[tuple[int, str], tuple[weakref.ReferenceType, "Storage"]] = {}


def _cached_instance(settings: Settings, backend: str, build):
    """Return a cached backend for this (Settings object, backend) pair, or build one.

    Keyed on (id(settings), backend) but verified via weakref to prevent CPython
    id reuse; dead references are pruned so the cache cannot leak memory. The
    backend MUST be part of the key: callers may flip ``settings.storage_backend``
    on a live Settings instance (tests do exactly that), and the pre-cache
    contract re-resolved the backend class on every call.
    """
    dead_keys = [k for k, (r, _) in _STORAGE_INSTANCES.items() if r() is None]
    for k in dead_keys:
        _STORAGE_INSTANCES.pop(k, None)

    key = (id(settings), backend)
    ref_obj, cached = _STORAGE_INSTANCES.get(key, (None, None))
    if ref_obj is not None and ref_obj() is settings:
        return cached

    cached = build()
    _STORAGE_INSTANCES[key] = (weakref.ref(settings), cached)
    return cached


def get_storage(settings: Settings | None = None) -> "Storage":
    """Return the configured storage backend for ``settings``."""
    settings = settings or get_settings()
    backend = (settings.storage_backend or "local").strip().lower()

    if backend == "s3":
        from packages.storage.s3 import ObjectStorage

        return _cached_instance(settings, backend, lambda: ObjectStorage(settings))
    if backend == "telegram":
        from packages.storage.telegram import TelegramStorage

        return _cached_instance(settings, backend, lambda: TelegramStorage(settings))
    from packages.storage.local import LocalStorage

    return _cached_instance(settings, backend, lambda: LocalStorage(settings))
