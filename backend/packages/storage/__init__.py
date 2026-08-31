"""Storage backend factory.

``get_storage()`` returns the configured backend: local filesystem (default, no
external deps) or S3-compatible object storage (Garage / R2 / B2). Both expose
the same async contract: ``ensure_bucket``, ``upload_file``, ``presign_download``
(``download=`` toggles attachment disposition), and ``delete``.
"""
from __future__ import annotations

import weakref
from typing import TYPE_CHECKING

from packages.core.settings import Settings, get_settings

if TYPE_CHECKING:
    from packages.storage.base import Storage
    from packages.storage.telegram import TelegramStorage

_TELEGRAM_INSTANCES: dict[int, tuple[weakref.ReferenceType, TelegramStorage]] = {}


def get_storage(settings: Settings | None = None) -> "Storage":
    """Return the configured storage backend.

    The instance is cached only for Telegram: it owns a pooled httpx client and
    a rate limiter, and rebuilding it per request would both leak sockets and
    reset the 1-msg/second pacing that keeps us out of 429 territory.
    """
    settings = settings or get_settings()
    backend = (settings.storage_backend or "local").strip().lower()

    if backend == "s3":
        from packages.storage.s3 import ObjectStorage
        return ObjectStorage(settings)
    if backend == "telegram":
        # Only this backend is cached: it owns a pooled httpx client and the
        # 1-msg/second limiter, and rebuilding it per request would leak sockets
        # and reset the pacing that keeps us out of 429 territory.
        #
        # Keyed on id(settings) but verified via weakref to prevent CPython id reuse.
        from packages.storage.telegram import TelegramStorage

        # Cleanup dead references to keep the cache from leaking memory
        dead_keys = [k for k, (r, _) in _TELEGRAM_INSTANCES.items() if r() is None]
        for k in dead_keys:
            _TELEGRAM_INSTANCES.pop(k, None)

        ref_obj, cached = _TELEGRAM_INSTANCES.get(id(settings), (None, None))
        if ref_obj is not None and ref_obj() is settings:
            return cached

        cached = TelegramStorage(settings)
        _TELEGRAM_INSTANCES[id(settings)] = (weakref.ref(settings), cached)
        return cached
    from packages.storage.local import LocalStorage
    return LocalStorage(settings)
