"""In-process queue for post-processing jobs."""
from __future__ import annotations

import asyncio
import time
import weakref

from packages.core.settings import get_settings

# Dedup key phan biet hai trang thai:
# - QUEUED: job van nam trong asyncio.Queue, chua ai nhan. Key KHONG het han
#   theo thoi gian: job cho lau hon queue_stale_key_seconds (concurrency=1,
#   hang doi dai) truoc day bi enqueue ban sao va chay hai lan. Job queued chi
#   mat khi consumer nhan no (mark_running), ack, reset(), hoac process chet
#   (queue object chet theo) -- khong co duong nao lam key queued mo coi trong
#   khi item van con trong hang doi.
# - RUNNING: job dang chay, key duoc touch moi lan progress duoc ghi. Chi
#   trang thai nay moi het han sau queue_stale_key_seconds khong touch: tien
#   trinh xu ly chet giua chung thi khong ai touch/ack, key tu nhien de
#   reconcile/sweeper dua lai vao hang doi. Mot job khoe (progress moi ~2s)
#   khong bao gio bi coi la mo coi.


def _stale_key_seconds() -> float:
    # Doc dong tai moi lan kiem tra: get_settings() da duoc lru_cache nen day
    # chi la mot attribute access, nhung tranh đong bang gia tri sai khi module
    # bi import truoc khi test thiet lap env.
    return float(get_settings().queue_stale_key_seconds)


class FinalizeQueue(asyncio.Queue[tuple[str, str] | str]):
    """Bounded queue with self-healing process-local deduplication."""

    def __init__(self, maxsize: int = 32) -> None:
        super().__init__(maxsize=maxsize)
        # key -> monotonic luc put. Khong het han theo thoi gian (xem tren).
        self._queued: dict[tuple[str, str], float] = {}
        # key -> monotonic lan touch cuoi khi dang chay. Het han sau
        # queue_stale_key_seconds khong touch.
        self._running: dict[tuple[str, str], float] = {}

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
        if key in self._queued:
            return True
        held_at = self._running.get(key)
        if held_at is None:
            return False
        if time.monotonic() - held_at >= _stale_key_seconds():
            # Job dang chay nhung khong touch qua lau: coi nhu chet, nha khoa
            # de sweeper cuu duoc session. Claim CAS o tang DB van chan chay
            # song song neu job cu thuc ra con song.
            self._running.pop(key, None)
            return False
        return True

    def is_held(self, kind_or_id: str | tuple[str, str], id_val: str | None = None) -> bool:
        """True neu da co ban sao queued/running cua job nay.

        Cho phep caller phan biet put_unique=False do trung lap (khong can
        lam gi) voi do hang doi day (can sweeper thu lai sau).
        """
        key, _ = self._normalize_key(kind_or_id, id_val)
        return self._is_held(key)

    def mark_running(self, kind_or_id: str | tuple[str, str], id_val: str | None = None) -> None:
        """Consumer goi ngay khi nhan job: queued -> running (bat dau tinh stale)."""
        key, _ = self._normalize_key(kind_or_id, id_val)
        self._queued.pop(key, None)
        self._running[key] = time.monotonic()

    def touch(self, kind_or_id: str | tuple[str, str], id_val: str | None = None) -> None:
        """Xac nhan job dang chay va khoe, gia han them thoi gian stale.

        Duoc goi tu vong lap progress cua finalize/delete: chang han finalize
        mot stream 3h voi nhip Telegram cham se ghi progress moi ~2s, nen key
        khong the het han giua chung nua. Neu tien trinh that su chet, khong ai
        touch -> key tu nhien sau queue_stale_key_seconds.
        """
        key, _ = self._normalize_key(kind_or_id, id_val)
        if key in self._running:
            self._running[key] = time.monotonic()
        elif key in self._queued:
            # Consumer chua goi mark_running (duong cu): van ghi nhan hoat dong.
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
        # Only the running key is ours to clear: a duplicate enqueued after
        # this job's running key went stale owns the _queued entry, and
        # popping it would let a third copy enqueue behind it.
        self._running.pop(key, None)

    def reset(self) -> None:
        """Xoa toan bo trang thai dedup.

        Duoc goi khi postprocess_loop khoi dong lai sau su co: cac item con
        trong hang doi asyncio da mat cung task cu, nen giu lai key chi lam
        chan viec dua lai vao hang doi.
        """
        self._queued.clear()
        self._running.clear()


finalize_queue = FinalizeQueue(maxsize=max(1, get_settings().finalize_queue_maxsize))


# --- A-R2: session-opened wakeup for the recorder claim loop -----------------
# Poller and recorder run as concurrent tasks in ONE worker process/event
# loop (apps/worker/main.py), so an in-process asyncio.Event can wake the
# claim loop the moment a pending session is committed instead of waiting
# out its 8s idle sleep (mean ~4s live->claim latency saved). Sessions
# opened from other processes (API failover reset) simply fall back to the
# existing timed poll. Events are per-loop (weak keys) so test loops and a
# supervised loop restart never share a loop-bound primitive.
_SESSION_OPENED_EVENTS: weakref.WeakKeyDictionary[
    asyncio.AbstractEventLoop, asyncio.Event
] = weakref.WeakKeyDictionary()


def _session_opened_event() -> asyncio.Event:
    loop = asyncio.get_running_loop()
    event = _SESSION_OPENED_EVENTS.get(loop)
    if event is None:
        event = asyncio.Event()
        _SESSION_OPENED_EVENTS[loop] = event
    return event


def notify_session_opened() -> None:
    """Wake the recorder claim loop (same process/loop only; no-op otherwise)."""
    try:
        _session_opened_event().set()
    except RuntimeError:
        # No running loop (sync caller): the timed claim poll still applies.
        pass


async def wait_session_opened_or_timeout(timeout: float) -> bool:
    """Sleep up to ``timeout``, returning True early if a session opened.

    The event is cleared on wake so one notification causes exactly one
    extra claim pass; a notification landing while the claim loop is busy
    (not waiting) makes the next wait return immediately instead of being
    lost.
    """
    event = _session_opened_event()
    if event.is_set():
        event.clear()
        return True
    try:
        await asyncio.wait_for(event.wait(), timeout=max(0.0, timeout))
    except TimeoutError:
        return False
    event.clear()
    return True
