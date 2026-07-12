"""Storage backend factory.

``get_storage()`` returns the configured backend: local filesystem (default, no
external deps) or S3-compatible object storage (Garage / R2 / B2). Both expose
the same async contract: ``ensure_bucket``, ``upload_file``, ``presign_download``
(``download=`` toggles attachment disposition), and ``delete``.
"""
from __future__ import annotations

from packages.core.settings import Settings, get_settings


def get_storage(settings: Settings | None = None):
    settings = settings or get_settings()
    backend = (settings.storage_backend or "local").strip().lower()
    if backend == "s3":
        from packages.storage.s3 import ObjectStorage

        return ObjectStorage(settings)
    from packages.storage.local import LocalStorage

    return LocalStorage(settings)
