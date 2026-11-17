"""Storage backend contract (Protocol) + shared result type.

Truoc day `UploadResult` duoc khai bao 3 lan (local/s3/telegram) va cac caller
duck-type qua `getattr(storage, "supports_local_path", True)`. Protocol nay la
nguon su that cho contract chung: ensure_bucket / upload_file / presign_download
/ delete (+ capability flags). Cac backend moi phai tuan theo protocol nay.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Protocol, runtime_checkable


@dataclass
class UploadResult:
    """Ket qua mot lan upload: key logic + dung luong thuc te da luu."""

    key: str
    size_bytes: int


@runtime_checkable
class Storage(Protocol):
    """Async storage contract duoc chia se boi local / s3 / telegram."""

    supports_local_path: bool

    async def ensure_bucket(self) -> None: ...

    # Backend-specific routing kwargs (e.g. Telegram's chat_id/bot_token) are
    # accepted by every implementation; non-Telegram backends ignore them.
    async def upload_file(
        self, path: str, key: str, content_type: str, **kwargs: Any
    ) -> UploadResult: ...

    async def presign_download(self, key: str, download: bool = False) -> str: ...

    async def delete(self, *keys: str) -> None: ...
