"""In-process queue for post-processing jobs."""
from __future__ import annotations

import asyncio
import os
import time

# Neu mot job bi ket qua lau hon nguong nay ma khong ai ack, coi nhu tien trinh
# xu ly da chet giua chung va CHO PHEP dua lai vao hang doi. Khong co van nay,
# mot lan huy task dung sai thoi diem se lam session do KHONG BAO GIO duoc
# finalize lai nua (khoa vinh vien vi key con ket trong _queued).
_STALE_KEY_SECONDS = 3600.0


class FinalizeQueue(asyncio.Queue[tuple[str, str] | str]):
    """Bounded queue with self-healing process-local deduplication."""

    def __init__(self, maxsize: int = 32) -> None:
        super().__init__(maxsize=maxsize)
        # key -> thoi diem monotonic luc key duoc nhan. Truoc day la mot set nen
        # khong the phan biet "dang cho xu ly" voi "ket vinh vien".
        self._queued: dict[tuple[str, str], float] = {}

    def _normalize_key(
        self, kind_or_id: str | tuple[str, str], id_val: str | None = None
    ) -> tuple[tuple[str, str], tuple[str, str] | str]:
        if isinstance(kind_or_id, tuple):
            k, i = str(kind_or_id[0]), str(kind_or_id[1])
            return (k, i), (k, i)
        if id_val is not None:
            k, i = str(kind_or_id), str(id_val)
            return (k, i), (k, i)
        s = str(kind_or_id)
        return ("finalize", s), s

    def _is_held(self, key: tuple[str, str]) -> bool:
        held_at = self._queued.get(key)
        if held_at is None:
            return False
        if time.monotonic() - held_at >= _STALE_KEY_SECONDS:
            # Khoa mo coi: nha ra de lan reconcile ke tiep cuu duoc session.
            self._queued.pop(key, None)
            return False
        return True

    async def put_unique(
        self, kind_or_id: str | tuple[str, str], id_val: str | None = None
    ) -> bool:
        key, item = self._normalize_key(kind_or_id, id_val)
        if self._is_held(key):
            return False
        self._queued[key] = time.monotonic()
        try:
            self.put_nowait(item)
            return True
        except asyncio.QueueFull:
            self._queued.pop(key, None)
            return False
        except BaseException:
            self._queued.pop(key, None)
            raise

    def ack(self, kind_or_id: str | tuple[str, str], id_val: str | None = None) -> None:
        key, _ = self._normalize_key(kind_or_id, id_val)
        self._queued.pop(key, None)

    def reset(self) -> None:
        """Xoa toan bo trang thai dedup.

        Duoc goi khi postprocess_loop khoi dong lai sau su co: cac item con
        trong hang doi asyncio da mat cung task cu, nen giu lai key chi lam
        chan viec dua lai vao hang doi.
        """
        self._queued.clear()


finalize_queue = FinalizeQueue(int(os.environ.get("FINALIZE_QUEUE_MAXSIZE", "32")))
