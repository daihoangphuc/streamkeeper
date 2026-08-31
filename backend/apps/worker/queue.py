"""In-process queue for post-processing jobs."""
from __future__ import annotations

import asyncio
import time

from packages.core.settings import get_settings

# Neu mot job khong bao cao hoat dong (touch/ack) trong khoang nay thi coi nhu
# tien trinh xu ly da chet giua chung va CHO PHEP dua lai vao hang doi. Truoc
# day day la hang so 3600 tinh tu luc put: mot finalize dai hon 1h (stream dai,
# Telegram cham nhip) bi key het han GIUA CHUNG va bi chay hai lan dong thoi.
# Bay gio key duoc touch moi lan progress duoc ghi, nen "stale" nghia thuc su
# la "khong co hoat dong nao" -- mot job khoe khong bao gio bi coi la mo coi.
# Khong co van nay, mot lan huy task dung sai thoi diem se lam session do
# KHONG BAO GIO duoc finalize lai nua (khoa vinh vien vi key con ket trong
# _queued).


def _stale_key_seconds() -> float:
    # Doc dong tai moi lan kiem tra: get_settings() da duoc lru_cache nen day
    # chi la mot attribute access, nhung tranh đong bang gia tri sai khi module
    # bi import truoc khi test thiet lap env.
    return float(get_settings().queue_stale_key_seconds)


class FinalizeQueue(asyncio.Queue[tuple[str, str] | str]):
    """Bounded queue with self-healing process-local deduplication."""

    def __init__(self, maxsize: int = 32) -> None:
        super().__init__(maxsize=maxsize)
        # key -> thoi diem monotonic lan CUOI CUNG key duoc xac nhan con song
        # (put hoac touch). Truoc day la mot set nen khong the phan biet "dang
        # cho xu ly" voi "ket vinh vien".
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
        if time.monotonic() - held_at >= _stale_key_seconds():
            # Khoa mo coi: nha ra de lan reconcile ke tiep cuu duoc session.
            self._queued.pop(key, None)
            return False
        return True

    def touch(self, kind_or_id: str | tuple[str, str], id_val: str | None = None) -> None:
        """Xac nhan job dang chay va khoe, gia han them thoi gian stale.

        Duoc goi tu vong lap progress cua finalize/delete: chang han finalize
        mot stream 3h voi nhip Telegram cham se ghi progress moi ~2s, nen key
        khong the het han giua chung nua. Neu tien trinh that su chet, khong ai
        touch -> key tu nhien sau queue_stale_key_seconds.
        """
        key, _ = self._normalize_key(kind_or_id, id_val)
        if key in self._queued:
            self._queued[key] = time.monotonic()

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


finalize_queue = FinalizeQueue(maxsize=max(1, get_settings().finalize_queue_maxsize))
